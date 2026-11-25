import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const defaultConfigPath = fileURLToPath(new URL('../hindsight-evaluation.config.json', import.meta.url));
const workerPath = fileURLToPath(new URL('./evaluate-hindsight-worker.mjs', import.meta.url));
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const writeJson = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);

/** A plan reads explicit files only; it never boots DSH or contacts either service. */
export function planEvaluation(config) {
  const missing = [];
  const value = (label, input) => {
    if (typeof input !== 'string' || input.trim() === '') missing.push(`${label}: 未配置`);
  };
  for (const key of ['nodeCommand', 'hostPackageJson', 'cordisConfigPath', 'nativeCodingAgentConfigPath', 'profileLabel', 'expectedDshVersion']) {
    value(`runtime.${key}`, config.runtime?.[key]);
  }
  for (const key of ['hostPackageJson', 'cordisConfigPath', 'nativeCodingAgentConfigPath']) {
    const path = config.runtime?.[key];
    if (path && (!isAbsolute(path) || !existsSync(path))) missing.push(`runtime.${key}: 需要已准备的绝对文件路径`);
  }
  for (const key of ['apiUrl', 'bankId', 'datasetDescription', 'preparedAt']) value(`bank.${key}`, config.bank?.[key]);
  for (const key of ['provider', 'model']) value(`model.${key}`, config.model?.[key]);
  value('outputDirectory', config.outputDirectory);
  if (config.outputDirectory && !isAbsolute(config.outputDirectory)) missing.push('outputDirectory: 需要绝对路径');
  if (!Array.isArray(config.tasks) || !config.tasks.length) missing.push('tasks: 尚未指定真实任务和验收命令');
  for (const task of config.tasks ?? []) {
    for (const key of ['id', 'prompt', 'sourceWorkspace']) value(`tasks.${task.id}.${key}`, task[key]);
    if (task.sourceWorkspace && (!isAbsolute(task.sourceWorkspace) || !existsSync(task.sourceWorkspace))) missing.push(`tasks.${task.id}.sourceWorkspace: 工作区副本来源尚未准备`);
    value(`tasks.${task.id}.acceptance.command`, task.acceptance?.command);
    if (!Array.isArray(task.acceptance?.args)) missing.push(`tasks.${task.id}.acceptance.args: 需要参数数组`);
  }
  for (const key of ['repetitions', 'taskTimeoutMs', 'workerTimeoutMs', 'acceptanceTimeoutMs']) {
    if (!Number.isInteger(config[key]) || config[key] <= 0) missing.push(`${key}: 需要正整数`);
  }
  const groupIds = (config.groups ?? []).map((group) => group.id);
  if (!groupIds.length || new Set(groupIds).size !== groupIds.length) missing.push('groups: 需要不同名称的实验组');
  if (!Array.isArray(config.groupOrder) || config.groupOrder.length !== groupIds.length || new Set(config.groupOrder).size !== groupIds.length || config.groupOrder.some((id) => !groupIds.includes(id))) {
    missing.push('groupOrder: 必须恰好包含每个实验组一次');
  }
  for (const group of config.groups ?? []) {
    const settings = groupSettings(config, group);
    for (const key of ['retainSessions', 'autoSeed', 'autoUpdate', 'codebaseSurvey', 'manageBankConfig', 'dynamicBankId', 'optInOnly']) {
      if (settings[key] !== false) missing.push(`groups.${group.id}: ${key} 必须显式为 false 才符合本次只读评测定义`);
    }
  }
  const nativePath = join(homedir(), '.hindsight', 'coding-agent.json');
  if (config.runtime?.nativeCodingAgentConfigPath && resolve(config.runtime.nativeCodingAgentConfigPath) !== nativePath) {
    missing.push(`当前账户原生配置为 ${nativePath}；请在准备好的独立运行环境执行，profile 不隔离此文件`);
  }
  if (config.runtime?.hostPackageJson && existsSync(config.runtime.hostPackageJson)) {
    const host = readJson(config.runtime.hostPackageJson);
    if (host.version !== config.runtime.expectedDshVersion) missing.push(`DSH 实际版本 ${host.version} 与已指定版本 ${config.runtime.expectedDshVersion} 不同`);
  }
  return {
    ready: missing.length === 0,
    missing,
    nativeConfigPath: nativePath,
    trials: missing.length ? [] : buildTrials(config),
    note: 'plan 不调用模型或 Hindsight。请在已准备的独立账户/运行环境执行；准备记录仅是实验元数据，不代表服务端内容已冻结。',
  };
}

export function groupSettings(config, group) {
  return { ...config.hindsight, ...group.overrides, apiUrl: config.bank.apiUrl, bankId: config.bank.bankId };
}

/** Flatten the native DSH layer before applying one unambiguous trial definition. */
export function trialNativeConfig(nativeBase, settings) {
  const result = { ...nativeBase, ...nativeBase.harnesses?.dsh, ...settings };
  for (const key of ['harnesses', 'paths', 'banks', 'mapPathToBank', 'bankIdTemplate', 'optInPaths']) delete result[key];
  return result;
}

/** Rotate the group order for successive task/repetition blocks, retaining all runs. */
export function buildTrials(config) {
  const trials = [];
  for (let repetition = 1; repetition <= config.repetitions; repetition++) {
    for (const [taskIndex, task] of config.tasks.entries()) {
      const offset = (repetition - 1 + taskIndex) % config.groupOrder.length;
      const order = [...config.groupOrder.slice(offset), ...config.groupOrder.slice(0, offset)];
      for (const groupId of order) trials.push({ taskId: task.id, groupId, repetition });
    }
  }
  return trials;
}

/** Preserve real child failure/timeout/output; no shell or parameter environment is introduced. */
export function runCommand(command, args, { cwd, timeoutMs }) {
  assert.notEqual(process.platform, 'win32', '当前评测执行器使用 POSIX 进程组；请在准备好的 Linux/Unix 环境执行');
  return new Promise((done) => {
    const child = spawn(command, args, { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let error = null;
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (failure) => { error = failure.message; });
    const timer = setTimeout(() => { timedOut = true; process.kill(-child.pid, 'SIGKILL'); }, timeoutMs);
    child.on('close', (exitCode, signal) => {
      clearTimeout(timer);
      done({ exitCode, signal, timedOut, error, stdout, stderr });
    });
  });
}

export function trialStatus(execution, runtime, acceptance) {
  return execution.timedOut || runtime?.status === 'timed_out' || acceptance.timedOut ? 'timed_out'
    : execution.exitCode === 0 && runtime?.phase === 'finished' && runtime.status === 'completed' && acceptance.exitCode === 0 ? 'passed' : 'failed';
}

export async function evaluate(config, configPath) {
  const plan = planEvaluation(config);
  assert.ok(plan.ready, plan.missing.join('\n'));
  mkdirSync(config.outputDirectory, { recursive: true });
  const output = mkdtempSync(join(config.outputDirectory, 'hindsight-evaluation-'));
  const nativeOriginal = readFileSync(config.runtime.nativeCodingAgentConfigPath, 'utf8');
  const nativeBase = JSON.parse(nativeOriginal);
  const report = { schemaVersion: 1, startedAt: new Date().toISOString(), configPath, model: config.model, bank: config.bank, profileLabel: config.runtime.profileLabel, results: [] };
  // Each worker terminates before the next native configuration is written.
  try {
    for (const trial of plan.trials) {
      const directory = mkdtempSync(join(output, 'trial-'));
      const task = config.tasks.find((item) => item.id === trial.taskId);
      const group = config.groups.find((item) => item.id === trial.groupId);
      const workspace = join(directory, 'workspace');
      const startedAt = Date.now();
      const result = { ...trial, groupLabel: group.label, directory, workspace, model: config.model, status: 'failed', runtime: null, acceptance: null };
      try {
        cpSync(task.sourceWorkspace, workspace, { recursive: true });
        const settings = groupSettings(config, group);
        writeJson(config.runtime.nativeCodingAgentConfigPath, trialNativeConfig(nativeBase, settings));
        const workerInput = join(directory, 'input.json');
        const workerResult = join(directory, 'runtime.json');
        writeJson(workerInput, { runtime: config.runtime, model: config.model, task, workspace, settings, timeoutMs: config.taskTimeoutMs, resultPath: workerResult });
        const execution = await runCommand(config.runtime.nodeCommand, [workerPath, workerInput], { cwd: workspace, timeoutMs: config.workerTimeoutMs });
        writeFileSync(join(directory, 'worker.stdout.log'), execution.stdout);
        writeFileSync(join(directory, 'worker.stderr.log'), execution.stderr);
        result.process = { exitCode: execution.exitCode, signal: execution.signal, timedOut: execution.timedOut, error: execution.error };
        result.runtime = existsSync(workerResult) ? readJson(workerResult) : null;
        result.acceptance = await runCommand(task.acceptance.command, task.acceptance.args, { cwd: workspace, timeoutMs: config.acceptanceTimeoutMs });
        writeFileSync(join(directory, 'acceptance.stdout.log'), result.acceptance.stdout);
        writeFileSync(join(directory, 'acceptance.stderr.log'), result.acceptance.stderr);
        result.acceptance = { exitCode: result.acceptance.exitCode, signal: result.acceptance.signal, timedOut: result.acceptance.timedOut, error: result.acceptance.error };
        result.status = trialStatus(execution, result.runtime, result.acceptance);
      } catch (error) {
        result.error = error.message;
      }
      result.durationMs = Date.now() - startedAt;
      report.results.push(result);
      writeJson(join(directory, 'result.json'), result);
      writeJson(join(output, 'report.json'), report);
    }
  } finally {
    writeFileSync(config.runtime.nativeCodingAgentConfigPath, nativeOriginal);
  }
  report.finishedAt = new Date().toISOString();
  writeJson(join(output, 'report.json'), report);
  return { output, report };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, inputPath = defaultConfigPath] = process.argv.slice(2);
  assert.ok(mode === '--plan' || mode === '--run', 'Usage: node scripts/evaluate-hindsight.mjs --plan|--run [config.json]');
  const configPath = resolve(inputPath);
  const config = readJson(configPath);
  if (mode === '--plan') console.log(JSON.stringify(planEvaluation(config), null, 2));
  else {
    const { output, report } = await evaluate(config, configPath);
    console.log(JSON.stringify({ output, results: report.results.map(({ taskId, groupId, repetition, status }) => ({ taskId, groupId, repetition, status })) }, null, 2));
    if (report.results.some(({ status }) => status !== 'passed')) process.exitCode = 1;
  }
}
