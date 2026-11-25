import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative } from 'node:path';
import { resolveWorkspaceOverrides, resolveDetailConnection } from '../index.js';
import managerConfig from '../manager.config.json' with { type: 'json' };

function workspace(t) {
  const directory = mkdtempSync(join(tmpdir(), 'hindsight-workspace-config-'));
  const main = join(directory, 'long-main-repository');
  const linked = join(directory, 'linked');
  const metadata = join(main, '.git', 'worktrees', 'linked');
  const cwd = join(linked, 'nested');
  mkdirSync(metadata, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(linked, '.git'), `gitdir: ${relative(linked, metadata)}\n`);
  writeFileSync(join(metadata, 'commondir'), '../..\n');
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return { directory, main, linked, cwd };
}

test('worktree lookup applies cwd matches before main-repository matches', (t) => {
  const f = workspace(t);
  const configured = { mapPathToBank: { [f.directory]: 'cwd', [f.main]: 'main' },
    paths: { [f.directory]: { apiToken: 'cwd-token' }, [f.main]: { apiToken: 'main-token' } } };
  const local = resolveWorkspaceOverrides(configured, f.cwd);
  assert.equal(local.originalId, 'cwd');
  assert.equal(local.path.apiToken, 'cwd-token');
  delete configured.mapPathToBank[f.directory];
  delete configured.paths[f.directory];
  const inherited = resolveWorkspaceOverrides(configured, f.cwd);
  assert.equal(inherited.originalId, 'main');
  assert.equal(inherited.path.apiToken, 'main-token');
});

test('dynamic templates distinguish the current directory from its main repository', (t) => {
  const f = workspace(t);
  const configured = { bankIdTemplate: '{harness}::{project}::{gitProject}' };
  assert.equal(resolveWorkspaceOverrides(configured, f.cwd).originalId, `dsh::nested::${basename(f.main)}`);
  assert.equal(resolveWorkspaceOverrides({ ...configured, resolveWorktrees: false }, f.cwd).originalId, 'dsh::nested::nested');
});

test('bare repository roots use the same main-project identity as official routing', (t) => {
  const f = workspace(t);
  const bare = join(f.directory, '.bare');
  const metadata = join(bare, 'worktrees', 'external');
  mkdirSync(metadata, { recursive: true });
  mkdirSync(join(bare, 'objects'));
  mkdirSync(join(bare, 'refs'));
  writeFileSync(join(bare, 'HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(join(bare, 'config'), '[core]\n\tbare = true\n');
  writeFileSync(join(metadata, 'commondir'), '../..\n');
  writeFileSync(join(f.linked, '.git'), `gitdir: ${metadata}\n`);
  const result = resolveWorkspaceOverrides({ bankIdTemplate: '{gitProject}' }, f.cwd);
  assert.equal(result.originalId, basename(f.directory));
});

test('worktree opt-in honors both main-repository sources and can be explicitly disabled', (t) => {
  const f = workspace(t);
  for (const source of [{ optInPaths: [f.main] }, { mapPathToBank: { [f.main]: 'main' } }]) {
    const configured = { bankId: 'static', optInOnly: true, ...source };
    assert.equal(resolveWorkspaceOverrides(configured, f.cwd).optedIn, true);
    assert.equal(resolveWorkspaceOverrides({ ...configured, resolveWorktrees: false }, f.cwd).optedIn, false);
  }
});

test('dynamic aliases and connection credentials follow the original bank and selected path', (t) => {
  const f = workspace(t);
  const configured = { apiUrl: 'http://memory.internal', apiToken: 'global-token', bankIdTemplate: 'review::{gitProject}',
    paths: { [f.main]: { bank: 'ignored', apiToken: 'path-token', autoInject: 'reflect' } },
    banks: { [`review::${basename(f.main)}`]: { bank: 'target', apiToken: 'selected-token', autoInject: 'none' },
      unrelated: { bank: 'target', apiToken: 'unrelated-token', disabled: true } } };
  const target = { apiUrl: configured.apiUrl, bankId: 'target', workspaceRoot: f.cwd };
  const selected = resolveWorkspaceOverrides(configured, f.cwd);
  assert.equal(selected.finalId, 'target');
  assert.equal(selected.bank.autoInject, 'none');
  assert.equal(resolveDetailConnection(target, configured).apiToken, 'selected-token');
  assert.equal(resolveDetailConnection({ ...target, bankId: 'unrelated' }, configured), null);
  assert.equal(resolveDetailConnection({ ...target, apiUrl: 'http://different.internal' }, configured), null);
});

test('only referenced template context is required and unavailable context remains unknown', () => {
  assert.equal(resolveWorkspaceOverrides({ bankIdTemplate: '{project}' }, '/workspace').status, 'resolved');
  const configured = { bankIdTemplate: '{channel}::{user}::{project}' };
  assert.equal(resolveWorkspaceOverrides(configured, '/workspace').status, 'unknown');
  const defaults = { ...managerConfig.workspaceResolution,
    templateContext: { ...managerConfig.workspaceResolution.templateContext, channel: 'team', user: 'developer' } };
  assert.equal(resolveWorkspaceOverrides(configured, '/workspace', defaults).originalId, 'team::developer::workspace');
  assert.equal(resolveDetailConnection({ apiUrl: 'http://memory.internal', bankId: 'target', workspaceRoot: '/workspace' },
    { ...configured, apiUrl: 'http://memory.internal' }), null);
});

test('a filesystem root uses the configured official empty-project name', () => {
  assert.equal(resolveWorkspaceOverrides({}, '/').originalId, 'coding-agent::unknown');
  assert.equal(resolveWorkspaceOverrides({ bankIdTemplate: '{project}' }, '/').originalId, 'unknown');
});

test('a static original bank needs no cwd when no workspace routing is configured', () => {
  const target = { apiUrl: 'http://memory.internal', bankId: 'target' };
  const configured = { apiUrl: target.apiUrl, dynamicBankId: false, bankId: 'logical',
    banks: { logical: { bank: 'target', apiToken: 'selected-token' } } };
  assert.equal(resolveWorkspaceOverrides(configured).status, 'unknown');
  assert.equal(resolveDetailConnection(target, configured).apiToken, 'selected-token');
  assert.equal(resolveDetailConnection({ ...target, bankId: 'other' }, configured), null);
  assert.equal(resolveDetailConnection(target, { ...configured, paths: { '/unrelated': { autoInject: 'none' } } }).apiToken, 'selected-token');
  assert.equal(resolveDetailConnection(target, { ...configured, mapPathToBank: { '/repo': 'logical' } }), null);
  assert.equal(resolveDetailConnection(target, { ...configured, paths: { '/repo': { apiToken: 'path-token' } } }), null);
});

test('a Git read failure remains unresolved rather than becoming a non-Git bank', (t) => {
  const f = workspace(t);
  symlinkSync('config', join(f.main, '.git', 'config'));
  const configured = { bankIdTemplate: 'review::{gitProject}', apiUrl: 'http://memory.internal' };
  const result = resolveWorkspaceOverrides(configured, f.cwd);
  assert.equal(result.status, 'failed');
  assert.equal(result.originalId, undefined);
  assert.equal(resolveDetailConnection({ apiUrl: configured.apiUrl, bankId: 'target', workspaceRoot: f.cwd }, configured), null);
});
