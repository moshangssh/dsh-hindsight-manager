import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, normalize, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import managerConfig from './manager.config.json' with { type: 'json' };

const configuredDirectory = (directory) => normalize(directory === '~' || directory.startsWith('~/')
  ? join(homedir(), directory.slice(1)) : directory).replace(new RegExp(`\\${sep}+$`), '');
const within = (directory, root) => process.platform === 'win32'
  ? directory.toLowerCase() === root.toLowerCase() || directory.toLowerCase().startsWith(`${root.toLowerCase()}${sep}`)
  : directory === root || directory.startsWith(`${root}${sep}`);

function longest(map, directory) {
  let match;
  for (const [path, value] of Object.entries(map ?? {})) {
    const root = configuredDirectory(path);
    if (within(directory, root) && (!match || root.length > match.length)) match = { length: root.length, value };
  }
  return match?.value;
}

function entryKind(path) {
  try { return lstatSync(path).isDirectory() ? 'directory' : 'file'; }
  catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return 'absent';
    throw error;
  }
}

function optionalText(path) {
  return entryKind(path) === 'absent' ? null : readFileSync(path, 'utf8');
}

function rootOfGitDirectory(gitDirectory) {
  const pointer = optionalText(join(gitDirectory, 'commondir'))?.trim();
  const commonDirectory = pointer ? resolve(gitDirectory, pointer) : gitDirectory;
  if (entryKind(commonDirectory) !== 'directory') return null;
  const common = realpathSync(commonDirectory);
  const bare = /^\s*bare\s*=\s*true\s*$/im.test(optionalText(join(common, 'config')) ?? '');
  return basename(common) === '.git' || basename(common).startsWith('.') && bare ? dirname(common) : common;
}

function mainWorktree(directory) {
  try {
    let current = resolve(directory);
    for (;;) {
      const dotGit = join(current, '.git');
      const kind = entryKind(dotGit);
      let root;
      if (kind === 'directory') root = rootOfGitDirectory(dotGit);
      else if (kind === 'file') {
        const pointer = /^\s*gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, 'utf8'));
        if (pointer) root = rootOfGitDirectory(resolve(current, pointer[1]));
      }
      if (root) return { status: 'resolved', root };
      if (entryKind(join(current, 'HEAD')) === 'file' && entryKind(join(current, 'objects')) === 'directory'
        && entryKind(join(current, 'refs')) === 'directory') {
        root = rootOfGitDirectory(current);
        if (root) return { status: 'resolved', root };
      }
      const parent = dirname(current);
      if (parent === current) return { status: 'absent' };
      current = parent;
    }
  } catch (error) { return { status: 'failed', reason: `Git workspace lookup failed: ${error.message}` }; }
}

/** Resolve original routing before applying a bank alias. No observed target is used here. */
export function resolveWorkspaceOverrides(configured, cwd, defaults = managerConfig.workspaceResolution) {
  if (!cwd) {
    if ((configured.dynamicBankId ?? !configured.bankId) || Object.keys(configured.mapPathToBank ?? {}).length) {
      return { status: 'unknown', reason: 'workspace directory is unavailable' };
    }
    const originalId = configured.bankId || defaults.defaultStaticBankId;
    const bank = configured.banks?.[originalId];
    return { status: 'unknown', reason: 'workspace directory is unavailable',
      ...(configured.optInOnly && { optedIn: false }), originalId, bank,
      finalId: typeof bank?.bank === 'string' && bank.bank ? bank.bank : originalId };
  }
  const directory = normalize(cwd);
  let path = longest(configured.paths, directory);
  let mapped = longest(configured.mapPathToBank, directory);
  let optedIn = !configured.optInOnly || Boolean(mapped)
    || (configured.optInPaths ?? []).some((root) => within(directory, configuredDirectory(root)));
  const dynamic = configured.dynamicBankId ?? !configured.bankId;
  const template = configured.bankIdTemplate || defaults.defaultBankIdTemplate;
  const directories = [directory];
  let projectRoot;
  const needsRoot = (configured.resolveWorktrees ?? true) && (
    Object.keys(configured.paths ?? {}).length > 0 && path === undefined
    || Object.keys(configured.mapPathToBank ?? {}).length > 0 && mapped === undefined
    || !optedIn || !mapped && dynamic && template.includes('{gitProject}'));
  if (needsRoot) {
    const git = mainWorktree(directory);
    if (git.status === 'failed') return git;
    if (git.status === 'resolved') {
      projectRoot = git.root;
      if (projectRoot !== directory) directories.push(projectRoot);
      if (path === undefined) path = longest(configured.paths, projectRoot);
      if (mapped === undefined) mapped = longest(configured.mapPathToBank, projectRoot);
      optedIn ||= Boolean(mapped) || (configured.optInPaths ?? []).some((root) => within(projectRoot, configuredDirectory(root)));
    }
  }
  let originalId = mapped;
  if (!originalId) {
    if (!dynamic) originalId = configured.bankId || defaults.defaultStaticBankId;
    else {
      const values = { ...defaults.templateContext, project: basename(directory) || defaults.defaultProjectName,
        gitProject: basename(projectRoot ?? directory) || defaults.defaultProjectName };
      let missing;
      originalId = (configured.bankIdTemplate || defaults.defaultBankIdTemplate).replace(/\{([a-zA-Z_]+)\}/g, (_, name) => {
        if (typeof values[name] !== 'string' || !values[name]) { missing = name; return ''; }
        return values[name];
      });
      if (missing) return { status: 'unknown', reason: `bank template requires explicit ${missing}`, optedIn, path };
    }
  }
  const bank = configured.banks?.[originalId];
  const finalId = typeof bank?.bank === 'string' && bank.bank ? bank.bank : originalId;
  return { status: 'resolved', lookupDirectories: directories, optedIn, path, originalId, finalId, bank };
}
