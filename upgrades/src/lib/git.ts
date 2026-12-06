import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';

export interface GitResult {
  status: number;
  stdout: string;
  stderr: string;
}

/**
 * Room for `git status` of a large tree: past Node's 1 MiB default, output is cut off and the call
 * reports failure, which a caller must never mistake for "nothing there".
 */
const MAX_OUTPUT = 512 * 1024 * 1024;

export function git(cwd: string, args: string[], input?: string): GitResult {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', input, maxBuffer: MAX_OUTPUT });
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

export function gitOutput(cwd: string, args: string[]): string {
  const result = git(cwd, args);
  return result.status === 0 ? result.stdout.trim() : '';
}

export function isGitRepo(cwd: string): boolean {
  return gitOutput(cwd, ['rev-parse', '--is-inside-work-tree']) === 'true';
}

/**
 * Uncommitted changes, ignoring only the bookkeeping `apply` snapshots and restores around a rollback:
 * the project's own `.nestled/` (the one in `cwd`, resolved relative to the repository root) and the
 * repository root's. Another project's `.nestled/` in the same repository is someone's uncommitted
 * work like any other file: a clean start permits `reset --hard`, which would wipe it. Throws when
 * git cannot say: an unknown state must never be taken for a clean one.
 */
export function hasUncommittedChanges(cwd: string): boolean {
  const prefix = git(cwd, ['rev-parse', '--show-prefix']);
  if (prefix.status !== 0) throw new Error(`Unable to locate the project in its repository: ${prefix.stderr}`);
  const bookkeeping = [`${prefix.stdout.trim()}.nestled/`, '.nestled/'];
  // Untracked files count whatever `status.showUntrackedFiles` says: they are the user's work too.
  // Submodule `ignore` settings must not hide edits inside a submodule either. Paths come back
  // relative to the repository root, unquoted, with `-z`.
  const result = git(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignore-submodules=none']);
  if (result.status !== 0) throw new Error(`Unable to read the working tree status: ${result.stderr || result.stdout}`);
  const entries = result.stdout.split('\0');
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.length < 4) continue;
    const paths = [entry.slice(3)];
    // `XY new\0old\0`: a rename or copy carries its source as the next entry.
    if (/[RC]/.test(entry.slice(0, 2)) && entries[i + 1]) paths.push(entries[++i]);
    if (paths.some((path) => !bookkeeping.some((dir) => path.startsWith(dir)))) return true;
  }
  return false;
}

/** Branches that live on and are shared: never the head of an unattended upgrade PR. */
const LONG_LIVED_BRANCHES = ['main', 'master', 'develop', 'staging'];

/** Long-lived branch names for this repository: the usual ones, `extra`, and origin's default branch. */
export function longLivedBranches(cwd: string, extra: string[] = []): Set<string> {
  const names = new Set([...LONG_LIVED_BRANCHES, ...extra]);
  const originHead = gitOutput(cwd, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
  if (originHead.startsWith('origin/')) names.add(originHead.slice('origin/'.length));
  return names;
}

export function currentBranch(cwd: string): string {
  return gitOutput(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
}

/** In-progress operations, by the state file git keeps for each, and how to abandon one in place. */
const IN_PROGRESS: { state: string; quit: string[] }[] = [
  { state: 'MERGE_HEAD', quit: ['merge', '--quit'] },
  { state: 'CHERRY_PICK_HEAD', quit: ['cherry-pick', '--quit'] },
  { state: 'REVERT_HEAD', quit: ['revert', '--quit'] },
  { state: 'rebase-merge', quit: ['rebase', '--quit'] },
  { state: 'rebase-apply', quit: ['rebase', '--quit'] },
];

/** The merge, cherry-pick, revert or rebase in progress, if any, by the name of its state file. */
export function operationsInProgress(cwd: string): string[] {
  return IN_PROGRESS.filter(({ state }) => {
    const path = gitOutput(cwd, ['rev-parse', '--path-format=absolute', '--git-path', state]);
    return path !== '' && existsSync(path);
  }).map(({ state }) => state);
}

/**
 * Abandon any merge, cherry-pick, revert or rebase in progress without touching the index or the
 * working tree (`--quit`), so that HEAD can be moved back.
 */
export function quitOperations(cwd: string): void {
  for (const state of operationsInProgress(cwd)) {
    const entry = IN_PROGRESS.find((item) => item.state === state);
    if (entry) git(cwd, entry.quit);
  }
}

/**
 * Global options that keep git from running the repository's hooks, for checkouts we make on a tree
 * holding the user's uncommitted work: a `post-checkout` hook there could rewrite it.
 */
export const NO_HOOKS = ['-c', 'core.hooksPath=/dev/null'];

/**
 * Check out `branch`, creating it at HEAD if it doesn't exist. `hooks: false` runs no git hooks;
 * `overwriteIgnore: false` makes git refuse rather than overwrite ignored files the switch would replace.
 */
export function checkoutBranch(
  cwd: string,
  branch: string,
  options: { hooks?: boolean; overwriteIgnore?: boolean } = {},
): void {
  const existing = git(cwd, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
  const args = existing.status === 0 ? ['checkout', branch] : ['checkout', '-b', branch];
  if (options.overwriteIgnore === false) args.splice(1, 0, '--no-overwrite-ignore');
  const result = git(cwd, options.hooks === false ? [...NO_HOOKS, ...args] : args);
  if (result.status !== 0) {
    throw new Error(`Unable to checkout ${branch}: ${result.stderr || result.stdout}`);
  }
}

export function commitAll(cwd: string, message: string): string {
  if (!gitOutput(cwd, ['status', '--porcelain'])) {
    return gitOutput(cwd, ['rev-parse', '--short', 'HEAD']);
  }
  if (git(cwd, ['add', '-A']).status !== 0) return '';
  if (git(cwd, ['commit', '--no-gpg-sign', '-m', message]).status !== 0) return '';
  return gitOutput(cwd, ['rev-parse', '--short', 'HEAD']);
}

/**
 * Restore a working tree that we dirtied, safe only when the caller verified the
 * tree was clean before starting: reverts tracked edits and removes files our
 * patches added, but preserves `.nestled/` so the log we are about to write
 * survives. Never call this when the run started `--allow-dirty`: it reverts and
 * deletes every uncommitted change in the repository, the user's included.
 *
 * @deprecated `applyRun` no longer uses it; it rolls back only the paths a run
 * touched (see `RunChanges`). Kept for API compatibility.
 */
export function resetWorktree(cwd: string): void {
  git(cwd, ['checkout', '--', '.']);
  git(cwd, ['clean', '-fd', '-e', '.nestled']);
}

export function ensureRemote(cwd: string, name: string, url: string): void {
  const existing = gitOutput(cwd, ['remote', 'get-url', name]);
  if (!existing) {
    git(cwd, ['remote', 'add', name, url]);
  } else if (url && existing !== url) {
    git(cwd, ['remote', 'set-url', name, url]);
  }
}

export interface FetchOptions {
  depth?: number;
  filterBlobless?: boolean;
}

export function fetchRef(cwd: string, remote: string, ref: string, options: FetchOptions = {}): GitResult {
  const args = ['fetch'];
  if (options.depth) args.push(`--depth=${options.depth}`);
  if (options.filterBlobless) args.push('--filter=blob:none');
  args.push(remote, ref);
  return git(cwd, args);
}

/** Read a file from a git rev (e.g. `remote/branch`) without a checkout. */
export function showFile(cwd: string, rev: string, repoPath: string): string | null {
  const result = git(cwd, ['show', `${rev}:${repoPath}`]);
  return result.status === 0 ? result.stdout : null;
}

export interface PrOptions {
  branch: string;
  base: string;
  title: string;
  body: string;
}

export interface PrResult {
  status: 'created' | 'blocked';
  url?: string;
  reason?: string;
}

export function pushAndCreatePR(cwd: string, options: PrOptions): PrResult {
  const push = git(cwd, ['push', '-u', 'origin', options.branch]);
  if (push.status !== 0) {
    return { status: 'blocked', reason: `Push failed: ${push.stderr || push.stdout}` };
  }
  const pr = spawnSync(
    'gh',
    ['pr', 'create', '--title', options.title, '--base', options.base, '--head', options.branch, '--body', options.body],
    { cwd, encoding: 'utf8' },
  );
  if ((pr.status ?? 1) !== 0) {
    return { status: 'blocked', reason: `PR creation failed: ${pr.stderr || pr.stdout}` };
  }
  return { status: 'created', url: (pr.stdout ?? '').trim() };
}
