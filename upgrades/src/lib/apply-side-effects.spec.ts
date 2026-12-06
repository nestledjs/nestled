import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyRun } from './apply';
import { initBaseline, LedgerEntry, readUpgradeLog, writeUpgradeLog } from './baseline';
import { run } from './cli';

/**
 * `apply` is what an operator runs on their own PR branch, after recording outcomes by hand, to move
 * the baseline forward. It must not move them off that branch, and must not write outcomes over
 * theirs, or `blocked` of its own accord.
 */

function git(cwd: string, args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if ((result.status ?? 1) !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout ?? '';
}

const WORK_BRANCH = 'feature/record-upgrade-outcomes';

let repo: string;
let feedDir: string;

const manifestFile = () => join(feedDir, 'manifest.yaml');
const headBranch = () => git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
const headCommit = () => git(repo, ['rev-parse', 'HEAD']).trim();
const branches = () =>
  git(repo, ['branch', '--format=%(refname:short)'])
    .split('\n')
    .filter(Boolean);
const entry = (id: string) => readUpgradeLog(repo).upgrades[id];

/** Write `file` as `contents`, capture the diff into the feed as `patch`, then put the file back. */
function patchFor(patch: string, file: string, contents: string): void {
  const before = readFileSync(join(repo, file), 'utf8');
  writeFileSync(join(repo, file), contents, 'utf8');
  writeFileSync(join(feedDir, 'patches', patch), git(repo, ['diff', '--', file]), 'utf8');
  writeFileSync(join(repo, file), before, 'utf8');
}

interface FeedRelease {
  id: string;
  commit: string;
  notes: { id: string; patch: string }[];
}

function writeFeed(ceiling: string, releases: FeedRelease[]): void {
  const lines = ['schemaVersion: 1', 'channels:', `  stable: "${ceiling}"`, 'releases:'];
  for (const release of releases) {
    lines.push(`  - id: "${release.id}"`, `    templateCommit: ${release.commit}`, '    notes:');
    for (const note of release.notes) {
      lines.push(
        `      - id: ${note.id}`,
        `        title: ${note.id}`,
        '        delivery: code-patch',
        `        patch: patches/${note.patch}`,
      );
    }
  }
  writeFileSync(manifestFile(), `${lines.join('\n')}\n`, 'utf8');
}

/** Record outcomes in the ledger the way an operator does, and commit them on their branch. */
function recordByHand(entries: Record<string, LedgerEntry>): void {
  const log = readUpgradeLog(repo);
  Object.assign(log.upgrades, entries);
  writeUpgradeLog(repo, log);
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'record upgrade outcomes']);
}

/** Make `hello.txt` diverge so a patch built against `hello` no longer applies. */
function divergeHello(): void {
  writeFileSync(join(repo, 'hello.txt'), 'completely different\n', 'utf8');
  git(repo, ['commit', '-q', '-am', 'local product change']);
}

const apply = (extra: Parameters<typeof applyRun>[1] = {}) =>
  applyRun(repo, { manifestFile: manifestFile(), verification: [], ...extra });

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'nestled-repo-'));
  feedDir = mkdtempSync(join(tmpdir(), 'nestled-feed-'));
  mkdirSync(join(feedDir, 'patches'), { recursive: true });
  git(repo, ['init', '-q', '-b', 'develop']);
  git(repo, ['config', 'user.email', 'test@example.com']);
  git(repo, ['config', 'user.name', 'Test']);
  git(repo, ['config', 'commit.gpgsign', 'false']);
  writeFileSync(join(repo, 'hello.txt'), 'hello\n', 'utf8');
  writeFileSync(join(repo, 'other.txt'), 'other\n', 'utf8');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  initBaseline(repo, { at: '2026.01.0', channel: 'stable' });
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'baseline']);
  // The operator's own PR branch, where they record outcomes and run apply.
  git(repo, ['checkout', '-q', '-b', WORK_BRANCH]);
  patchFor('hello.diff', 'hello.txt', 'hello world\n');
  patchFor('other.diff', 'other.txt', 'other world\n');
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
  rmSync(feedDir, { recursive: true, force: true });
});

describe('apply leaves the checked-out branch alone', () => {
  it('applies on the current branch and creates no other branch', () => {
    writeFeed('2026.02.0', [{ id: '2026.02.0', commit: 'c2', notes: [{ id: 'note-1', patch: 'hello.diff' }] }]);

    const result = apply();

    expect(result.status).toBe('applied');
    expect(result.branch).toBe(WORK_BRANCH);
    expect(headBranch()).toBe(WORK_BRANCH);
    expect(branches().sort()).toEqual(['develop', WORK_BRANCH].sort());
    expect(readFileSync(join(repo, 'hello.txt'), 'utf8')).toBe('hello world\n');
    expect(git(repo, ['log', '-1', '--format=%s']).trim()).toBe('Apply Nestled upgrade note-1');
  });

  it('stays on the current branch when a patch fails', () => {
    divergeHello();
    writeFeed('2026.02.0', [{ id: '2026.02.0', commit: 'c2', notes: [{ id: 'note-1', patch: 'hello.diff' }] }]);
    const start = headCommit();

    const result = apply();

    expect(result.status).toBe('blocked');
    expect(headBranch()).toBe(WORK_BRANCH);
    expect(headCommit()).toBe(start);
    expect(branches().sort()).toEqual(['develop', WORK_BRANCH].sort());
  });

  it('stays on the current branch when verification fails', () => {
    writeFeed('2026.02.0', [{ id: '2026.02.0', commit: 'c2', notes: [{ id: 'note-1', patch: 'hello.diff' }] }]);
    const start = headCommit();

    const result = apply({ verification: ['false'] });

    expect(result.status).toBe('verification-failed');
    expect(headBranch()).toBe(WORK_BRANCH);
    expect(headCommit()).toBe(start);
    expect(readFileSync(join(repo, 'hello.txt'), 'utf8')).toBe('hello\n');
  });

  it('stays on the current branch through the CLI, as operators run it', () => {
    writeFeed('2026.02.0', [{ id: '2026.02.0', commit: 'c2', notes: [{ id: 'note-1', patch: 'hello.diff' }] }]);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      expect(run(['apply', '--project', repo, '--manifest', manifestFile()])).toBe(0);
    } finally {
      log.mockRestore();
    }
    expect(headBranch()).toBe(WORK_BRANCH);
    expect(readUpgradeLog(repo).template.baselineRelease).toBe('2026.02.0');
  });

  it('switches to nestled-update/<channel>-<ceiling> only when --branch is given', () => {
    writeFeed('2026.02.0', [{ id: '2026.02.0', commit: 'c2', notes: [{ id: 'note-1', patch: 'hello.diff' }] }]);

    const result = apply({ branch: true });

    expect(result.status).toBe('applied');
    expect(result.branch).toBe('nestled-update/stable-2026.02.0');
    expect(headBranch()).toBe('nestled-update/stable-2026.02.0');
  });

  it('switches to a named branch when --branch <name> is given', () => {
    writeFeed('2026.02.0', [{ id: '2026.02.0', commit: 'c2', notes: [{ id: 'note-1', patch: 'hello.diff' }] }]);

    const result = apply({ branch: 'chore/nestled-upgrades' });

    expect(result.branch).toBe('chore/nestled-upgrades');
    expect(headBranch()).toBe('chore/nestled-upgrades');
  });
});

describe('apply refuses up front what it could not finish cleanly', () => {
  it('will not apply on an existing --branch whose ledger differs, and goes back untouched', () => {
    writeFeed('2026.02.0', [{ id: '2026.02.0', commit: 'c2', notes: [{ id: 'note-1', patch: 'hello.diff' }] }]);
    git(repo, ['checkout', '-q', '-b', 'chore/nestled-upgrades']);
    recordByHand({ 'note-1': { status: 'blocked', notes: 'Recorded only on this branch.' } });
    git(repo, ['checkout', '-q', WORK_BRANCH]);
    const start = headCommit();

    expect(() => apply({ branch: 'chore/nestled-upgrades' })).toThrow(/different \.nestled\/upgrade-log\.yaml/);

    expect(headBranch()).toBe(WORK_BRANCH);
    expect(headCommit()).toBe(start);
    expect(readFileSync(join(repo, 'hello.txt'), 'utf8')).toBe('hello\n');
    expect(entry('note-1')).toBeUndefined();
    git(repo, ['checkout', '-q', 'chore/nestled-upgrades']);
    expect(entry('note-1')).toEqual({ status: 'blocked', notes: 'Recorded only on this branch.' });
  });

  it('refuses a PR from a detached HEAD before applying or recording anything', () => {
    writeFeed('2026.02.0', [{ id: '2026.02.0', commit: 'c2', notes: [{ id: 'note-1', patch: 'hello.diff' }] }]);
    git(repo, ['checkout', '-q', '--detach']);
    const start = headCommit();

    expect(() => apply({ autoPR: true })).toThrow(/detached/);

    expect(headCommit()).toBe(start);
    expect(entry('note-1')).toBeUndefined();
    expect(readUpgradeLog(repo).template.baselineRelease).toBe('2026.01.0');
  });

  it('refuses a PR from the base branch itself before applying or recording anything', () => {
    writeFeed('2026.02.0', [{ id: '2026.02.0', commit: 'c2', notes: [{ id: 'note-1', patch: 'hello.diff' }] }]);
    git(repo, ['checkout', '-q', 'develop']);
    const start = headCommit();

    expect(() => apply({ autoPR: true })).toThrow(/develop is a long-lived branch.*--branch/);

    expect(headCommit()).toBe(start);
    expect(entry('note-1')).toBeUndefined();
  });
});

describe('--branch never costs the operator their ledger', () => {
  it('refuses to switch over an untracked, ignored ledger', () => {
    writeFeed('2026.02.0', [{ id: '2026.02.0', commit: 'c2', notes: [{ id: 'note-1', patch: 'hello.diff' }] }]);
    git(repo, ['branch', 'chore/nestled-upgrades']);
    git(repo, ['rm', '-q', '--cached', '.nestled/upgrade-log.yaml']);
    writeFileSync(join(repo, '.gitignore'), '.nestled/upgrade-log.yaml\n', 'utf8');
    git(repo, ['add', '.gitignore']);
    git(repo, ['commit', '-q', '-m', 'keep the ledger local']);
    const log = readUpgradeLog(repo);
    log.upgrades['note-1'] = { status: 'in-progress', notes: 'Only on disk.' };
    writeUpgradeLog(repo, log);
    const ledger = readFileSync(join(repo, '.nestled', 'upgrade-log.yaml'), 'utf8');

    expect(() => apply({ branch: 'chore/nestled-upgrades' })).toThrow();

    expect(headBranch()).toBe(WORK_BRANCH);
    expect(readFileSync(join(repo, '.nestled', 'upgrade-log.yaml'), 'utf8')).toBe(ledger);
  });

  it('switches back from a branch that lacks the project directory', () => {
    const app = join(repo, 'app');
    mkdirSync(app);
    writeFileSync(join(app, 'hello.txt'), 'hello\n', 'utf8');
    initBaseline(app, { at: '2026.01.0', channel: 'stable' });
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'add app']);
    writeFileSync(
      join(feedDir, 'patches', 'app.diff'),
      ['--- a/app/hello.txt', '+++ b/app/hello.txt', '@@ -1 +1 @@', '-hello', '+hello world', ''].join('\n'),
      'utf8',
    );
    writeFeed('2026.02.0', [{ id: '2026.02.0', commit: 'c2', notes: [{ id: 'note-1', patch: 'app.diff' }] }]);
    git(repo, ['branch', 'chore/no-app', 'develop']);
    const start = headCommit();

    expect(() => applyRun(app, { manifestFile: manifestFile(), verification: [], branch: 'chore/no-app' })).toThrow(
      /different \.nestled\/upgrade-log\.yaml/,
    );

    expect(headBranch()).toBe(WORK_BRANCH);
    expect(headCommit()).toBe(start);
    expect(readFileSync(join(app, 'hello.txt'), 'utf8')).toBe('hello\n');
    expect(readUpgradeLog(app).template.baselineRelease).toBe('2026.01.0');
  });
});

describe('a PR is never opened from its own base branch', () => {
  it('refuses --branch naming the PR base before switching, applying or recording anything', () => {
    writeFeed('2026.02.0', [{ id: '2026.02.0', commit: 'c2', notes: [{ id: 'note-1', patch: 'hello.diff' }] }]);
    const start = headCommit();
    const developAt = git(repo, ['rev-parse', 'develop']).trim();

    expect(() => apply({ autoPR: true, branch: 'develop' })).toThrow(/develop is a long-lived branch.*--branch/);

    expect(headBranch()).toBe(WORK_BRANCH);
    expect(headCommit()).toBe(start);
    expect(git(repo, ['rev-parse', 'develop']).trim()).toBe(developAt);
    expect(entry('note-1')).toBeUndefined();
  });
});

describe('apply never commits where it should not', () => {
  const oneNote = () =>
    writeFeed('2026.02.0', [{ id: '2026.02.0', commit: 'c2', notes: [{ id: 'note-1', patch: 'hello.diff' }] }]);

  it.each(['main', 'master', 'staging', 'develop'])('refuses a PR on long-lived %s without --branch', (name) => {
    oneNote();
    if (name !== 'develop') git(repo, ['checkout', '-q', '-b', name]);
    else git(repo, ['checkout', '-q', 'develop']);
    const start = headCommit();

    expect(() => apply({ autoPR: true, defaultBranch: 'release' })).toThrow(
      new RegExp(`${name} is a long-lived branch; to open a PR, pass --branch`),
    );

    expect(headBranch()).toBe(name);
    expect(headCommit()).toBe(start);
    expect(entry('note-1')).toBeUndefined();
  });

  it("refuses a PR on origin's default branch without --branch", () => {
    oneNote();
    git(repo, ['update-ref', 'refs/remotes/origin/trunk', 'HEAD']);
    git(repo, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk']);
    git(repo, ['checkout', '-q', '-b', 'trunk']);

    expect(() => apply({ autoPR: true })).toThrow(/trunk is a long-lived branch; to open a PR, pass --branch/);
    expect(entry('note-1')).toBeUndefined();
  });

  it('runs a PR from a working branch', () => {
    oneNote();

    const result = apply({ autoPR: true });

    expect(result.status).toBe('applied');
    expect(entry('note-1')).toBe('applied');
    // No remote in the fixture: the push is what fails, after the run, not a refusal before it.
    expect(result.pr?.status).toBe('blocked');
    expect(result.pr?.reason).toContain('Push failed');
  });

  it('refuses a detached HEAD without --pr, before applying or recording anything', () => {
    oneNote();
    git(repo, ['checkout', '-q', '--detach']);
    const start = headCommit();

    expect(() => apply()).toThrow(/HEAD is detached; check out the branch to apply on, or pass --branch/);

    expect(headCommit()).toBe(start);
    expect(readFileSync(join(repo, 'hello.txt'), 'utf8')).toBe('hello\n');
    expect(entry('note-1')).toBeUndefined();
  });

  it('applies from a detached HEAD onto an upgrade branch with --branch', () => {
    oneNote();
    git(repo, ['checkout', '-q', '--detach']);

    const result = apply({ branch: true });

    expect(result.status).toBe('applied');
    expect(headBranch()).toBe('nestled-update/stable-2026.02.0');
  });
});

describe('another project in the same repository keeps its uncommitted ledger', () => {
  const OTHER_LEDGER = join('other', '.nestled', 'upgrade-log.yaml');

  function monorepo(): string {
    const app = join(repo, 'app');
    mkdirSync(app);
    writeFileSync(join(app, 'hello.txt'), 'hello\n', 'utf8');
    initBaseline(app, { at: '2026.01.0', channel: 'stable' });
    mkdirSync(join(repo, 'other', '.nestled'), { recursive: true });
    writeFileSync(join(repo, OTHER_LEDGER), 'upgrades: {}\n', 'utf8');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'two projects']);
    writeFileSync(
      join(feedDir, 'patches', 'app.diff'),
      ['--- a/app/hello.txt', '+++ b/app/hello.txt', '@@ -1 +1 @@', '-hello', '+hello world', ''].join('\n'),
      'utf8',
    );
    writeFeed('2026.02.0', [{ id: '2026.02.0', commit: 'c2', notes: [{ id: 'note-1', patch: 'app.diff' }] }]);
    // The other project's operator is mid-way through recording outcomes.
    writeFileSync(join(repo, OTHER_LEDGER), 'upgrades:\n  other-note: adapted\n', 'utf8');
    return app;
  }

  it('counts it as uncommitted work, so a clean-tree run does not start', () => {
    const app = monorepo();

    expect(() => applyRun(app, { manifestFile: manifestFile(), verification: ['false'] })).toThrow(
      /uncommitted changes/,
    );

    expect(readFileSync(join(repo, OTHER_LEDGER), 'utf8')).toBe('upgrades:\n  other-note: adapted\n');
  });

  it('keeps it through the rollback of an --allow-dirty run', () => {
    const app = monorepo();

    const result = applyRun(app, { manifestFile: manifestFile(), verification: ['false'], allowDirty: true });

    expect(result.status).toBe('verification-failed');
    expect(readFileSync(join(repo, OTHER_LEDGER), 'utf8')).toBe('upgrades:\n  other-note: adapted\n');
    expect(readFileSync(join(app, 'hello.txt'), 'utf8')).toBe('hello\n');
  });

  it("still ignores the project's own uncommitted ledger", () => {
    const app = monorepo();
    git(repo, ['checkout', '-q', '--', OTHER_LEDGER]);
    const log = readUpgradeLog(app);
    log.upgrades['unrelated-note'] = 'skipped';
    writeUpgradeLog(app, log);

    const result = applyRun(app, { manifestFile: manifestFile(), verification: [] });

    expect(result.status).toBe('applied');
    expect(readUpgradeLog(app).upgrades['unrelated-note']).toBe('skipped');
  });
});

describe('a refused rollback keeps outcomes merged into a subdirectory project ledger', () => {
  it('does not put back the pre-run ledger over them on an --allow-dirty run', () => {
    const app = join(repo, 'app');
    mkdirSync(app);
    writeFileSync(join(app, 'hello.txt'), 'hello\n', 'utf8');
    initBaseline(app, { at: '2026.01.0', channel: 'stable' });
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'add app']);
    writeFileSync(
      join(feedDir, 'patches', 'app.diff'),
      ['--- a/app/hello.txt', '+++ b/app/hello.txt', '@@ -1 +1 @@', '-hello', '+hello world', ''].join('\n'),
      'utf8',
    );
    writeFeed('2026.02.0', [{ id: '2026.02.0', commit: 'c2', notes: [{ id: 'note-1', patch: 'app.diff' }] }]);
    // A colleague's branch records an outcome in the app's ledger.
    git(repo, ['checkout', '-q', '-b', 'colleague']);
    const theirs = readUpgradeLog(app);
    theirs.upgrades['their-note'] = 'adapted';
    writeUpgradeLog(app, theirs);
    git(repo, ['commit', '-q', '-am', 'their outcome']);
    git(repo, ['checkout', '-q', WORK_BRANCH]);
    // The operator has uncommitted work in progress: the app's ledger and an unrelated file.
    const mine = readUpgradeLog(app);
    mine.upgrades['my-note'] = 'in-progress';
    writeUpgradeLog(app, mine);
    writeFileSync(join(repo, 'other.txt'), 'my edit\n', 'utf8');

    const result = applyRun(app, {
      manifestFile: manifestFile(),
      allowDirty: true,
      verification: ['git stash -q; git merge -q --no-edit colleague; false'],
    });

    expect(result.blocked?.notRolledBack).toBeDefined();
    expect(readUpgradeLog(app).upgrades['their-note']).toBe('adapted');
  });
});

describe('rollback never resets over history the run did not make', () => {
  const ledgerFile = () => join(repo, '.nestled', 'upgrade-log.yaml');

  /** A colleague's branch, one commit ahead, whose ledger records an outcome of its own. */
  function colleagueBranch(): { theirs: string; theirLedger: string } {
    git(repo, ['checkout', '-q', '-b', 'colleague']);
    writeFileSync(join(repo, 'other.txt'), 'their work\n', 'utf8');
    const log = readUpgradeLog(repo);
    log.upgrades['their-note'] = { status: 'in-progress', notes: 'Theirs.' };
    writeUpgradeLog(repo, log);
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'their work']);
    const theirs = headCommit();
    const theirLedger = readFileSync(ledgerFile(), 'utf8');
    git(repo, ['checkout', '-q', WORK_BRANCH]);
    return { theirs, theirLedger };
  }

  beforeEach(() => {
    writeFeed('2026.02.0', [{ id: '2026.02.0', commit: 'c2', notes: [{ id: 'note-1', patch: 'hello.diff' }] }]);
  });

  it('leaves everything alone, their ledger included, when a failing step switches branches', () => {
    const { theirs, theirLedger } = colleagueBranch();

    const result = apply({ verification: ['git checkout -q colleague; false'] });

    expect(result.status).toBe('verification-failed');
    expect(result.blocked?.notRolledBack).toMatch(/HEAD moved from refs\/heads\/.* to refs\/heads\/colleague/);
    expect(headBranch()).toBe('colleague');
    expect(git(repo, ['rev-parse', 'colleague']).trim()).toBe(theirs);
    expect(readFileSync(join(repo, 'other.txt'), 'utf8')).toBe('their work\n');
    expect(readFileSync(ledgerFile(), 'utf8')).toBe(theirLedger);
    expect(git(repo, ['status', '--porcelain']).trim()).toBe('');
  });

  it('records nothing on either branch when a passing step switches branches', () => {
    const { theirs, theirLedger } = colleagueBranch();

    const result = apply({ verification: ['git checkout -q colleague'] });

    expect(result.status).toBe('blocked');
    expect(result.blocked?.reason).toContain('switched HEAD');
    expect(result.blocked?.notRolledBack).toBeDefined();
    expect(git(repo, ['rev-parse', 'colleague']).trim()).toBe(theirs);
    expect(readFileSync(ledgerFile(), 'utf8')).toBe(theirLedger);
    expect(readUpgradeLog(repo).template.baselineRelease).toBe('2026.01.0');
    // The run's own commit is still on the run's branch, for the operator to keep or undo.
    expect(git(repo, ['log', '-1', '--format=%s', WORK_BRANCH]).trim()).toBe('Apply Nestled upgrade note-1');
  });

  it('does not reset away commits a step merged in from another branch', () => {
    const { theirs } = colleagueBranch();

    const result = apply({ verification: ['git merge -q --no-edit colleague; false'] });

    expect(result.status).toBe('verification-failed');
    expect(result.blocked?.notRolledBack).toMatch(/the run did not make/);
    expect(headBranch()).toBe(WORK_BRANCH);
    expect(git(repo, ['rev-list', 'HEAD']).split('\n')).toContain(theirs);
  });

  it("never writes the run branch's uncommitted files onto the branch a step switched to", () => {
    colleagueBranch();
    writeFileSync(join(repo, 'other.txt'), 'user edit\n', 'utf8');

    const result = apply({ allowDirty: true, verification: ['git stash -q; git checkout -q colleague; false'] });

    expect(result.status).toBe('verification-failed');
    expect(headBranch()).toBe('colleague');
    expect(readFileSync(join(repo, 'other.txt'), 'utf8')).toBe('their work\n');
    expect(git(repo, ['status', '--porcelain']).trim()).toBe('');
  });

  it('keeps outcomes a step merged into the ledger when the rollback is refused', () => {
    colleagueBranch();

    const result = apply({ verification: ['git merge -q --no-edit colleague; false'] });

    expect(result.blocked?.notRolledBack).toBeDefined();
    expect(entry('their-note')).toEqual({ status: 'in-progress', notes: 'Theirs.' });
    expect(git(repo, ['status', '--porcelain', '--', '.nestled']).trim()).toBe('');
  });

  it('keeps outcomes a passing step merged into the ledger, and records its own beside them', () => {
    colleagueBranch();

    const result = apply({ verification: ['git merge -q --no-edit colleague'] });

    expect(result.status).toBe('applied');
    expect(entry('their-note')).toEqual({ status: 'in-progress', notes: 'Theirs.' });
    expect(entry('note-1')).toBe('applied');
    expect(readUpgradeLog(repo).template.baselineRelease).toBe('2026.02.0');
  });

  it('keeps a newer baseline a passing step merged in', () => {
    git(repo, ['checkout', '-q', '-b', 'ahead']);
    const log = readUpgradeLog(repo);
    log.template.baselineRelease = '2026.04.0';
    log.template.lastReviewedCommit = 'c4';
    writeUpgradeLog(repo, log);
    git(repo, ['commit', '-q', '-am', 'further along']);
    git(repo, ['checkout', '-q', WORK_BRANCH]);

    apply({ verification: ['git merge -q --no-edit ahead'] });

    expect(readUpgradeLog(repo).template.baselineRelease).toBe('2026.04.0');
    expect(readUpgradeLog(repo).template.lastReviewedCommit).toBe('c4');
  });

  it('keeps the ledger as it was read when a passing step deletes it', () => {
    const before = readUpgradeLog(repo).template;

    const result = apply({ verification: ['rm .nestled/upgrade-log.yaml'] });

    expect(result.status).toBe('applied');
    const after = readUpgradeLog(repo);
    expect(after.template.channel).toBe(before.channel);
    expect(after.template.originCommit).toBe(before.originCommit);
    expect(after.template.baselineRelease).toBe('2026.02.0');
    expect(after.upgrades['note-1']).toBe('applied');
  });

  it('records nothing when a passing step drops the applied commit', () => {
    const result = apply({ verification: ['git reset -q --hard HEAD~1'] });

    expect(result.status).toBe('blocked');
    expect(result.blocked?.notRolledBack).toMatch(/no longer in HEAD's history/);
    expect(entry('note-1')).toBeUndefined();
    expect(readUpgradeLog(repo).template.baselineRelease).toBe('2026.01.0');
  });

  it("records nothing when a later note's step rewrites away an earlier note's commit", () => {
    writeFeed('2026.02.0', [
      {
        id: '2026.02.0',
        commit: 'c2',
        notes: [
          { id: 'note-1', patch: 'hello.diff' },
          { id: 'note-2', patch: 'other.diff' },
        ],
      },
    ]);
    // On note-2's commit, a hook drops note-1's commit from under it, keeping note-2's.
    writeFileSync(
      join(repo, '.git', 'hooks', 'post-commit'),
      [
        '#!/bin/sh',
        '[ -n "$IN_HOOK" ] && exit 0',
        'git log -1 --format=%s | grep -q note-2 || exit 0',
        'IN_HOOK=1 git rebase -q --onto HEAD~2 HEAD~1',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );

    const result = apply();

    expect(result.status).toBe('blocked');
    // note-1's commit is gone; the rebase also rewrote note-2's, so both are reported.
    expect(result.blocked?.notRolledBack).toMatch(/\(note-1\).* no longer in HEAD's history/);
    expect(entry('note-1')).toBeUndefined();
    expect(entry('note-2')).toBeUndefined();
    expect(readUpgradeLog(repo).template.baselineRelease).toBe('2026.01.0');
  });

  it('records nothing when a post-commit hook drops the commit it ran for', () => {
    writeFileSync(
      join(repo, '.git', 'hooks', 'post-commit'),
      [
        '#!/bin/sh',
        'git log -1 --format=%s | grep -q "Apply Nestled upgrade" || exit 0',
        'git reset -q --hard HEAD~1',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );

    const result = apply();

    expect(result.status).toBe('blocked');
    expect(result.blocked?.notRolledBack).toMatch(/\(note-1\) is no longer in HEAD's history/);
    expect(entry('note-1')).toBeUndefined();
    expect(readUpgradeLog(repo).template.baselineRelease).toBe('2026.01.0');
  });

  it('finds the commit a commit-msg hook renamed, and records nothing when a hook then drops it', () => {
    writeFileSync(join(repo, '.git', 'hooks', 'commit-msg'), '#!/bin/sh\necho "chore: renamed" > "$1"\n', {
      mode: 0o755,
    });
    writeFileSync(
      join(repo, '.git', 'hooks', 'post-commit'),
      ['#!/bin/sh', 'git log -1 --format=%s | grep -q renamed || exit 0', 'git reset -q --hard HEAD~1', ''].join('\n'),
      { mode: 0o755 },
    );

    const result = apply();

    expect(result.status).toBe('blocked');
    expect(result.blocked?.notRolledBack).toMatch(/\(note-1\).* no longer in HEAD's history/);
    expect(entry('note-1')).toBeUndefined();
    expect(readUpgradeLog(repo).template.baselineRelease).toBe('2026.01.0');
  });

  describe('with an inherited GIT_REFLOG_ACTION', () => {
    const saved = process.env.GIT_REFLOG_ACTION;
    beforeEach(() => {
      process.env.GIT_REFLOG_ACTION = 'custom-tool';
    });
    afterEach(() => {
      if (saved === undefined) delete process.env.GIT_REFLOG_ACTION;
      else process.env.GIT_REFLOG_ACTION = saved;
    });

    it('still identifies the note commit and records it', () => {
      const result = apply();

      expect(result.status).toBe('applied');
      expect(entry('note-1')).toBe('applied');
    });

    it('still records nothing when a post-commit hook drops it', () => {
      writeFileSync(
        join(repo, '.git', 'hooks', 'post-commit'),
        ['#!/bin/sh', 'git log -1 --format=%s | grep -q "Apply Nestled" || exit 0', 'git reset -q --hard HEAD~1', ''].join(
          '\n',
        ),
        { mode: 0o755 },
      );

      const result = apply();

      expect(result.status).toBe('blocked');
      expect(result.blocked?.notRolledBack).toMatch(/\(note-1\).* no longer in HEAD's history/);
      expect(entry('note-1')).toBeUndefined();
    });
  });

  it('accepts a note that was already present and needed no commit', () => {
    writeFileSync(join(repo, 'hello.txt'), 'hello world\n', 'utf8');
    git(repo, ['commit', '-q', '-am', 'already there']);
    const start = headCommit();

    const result = apply();

    expect(result.status).toBe('applied');
    expect(headCommit()).toBe(start);
    expect(entry('note-1')).toBe('superseded');
    expect(readUpgradeLog(repo).template.baselineRelease).toBe('2026.02.0');
  });

  it('is not fooled by a pre-commit hook that touches HEAD before the note commit is dropped', () => {
    writeFileSync(join(repo, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\ngit reset -q --soft HEAD\n', { mode: 0o755 });
    writeFileSync(
      join(repo, '.git', 'hooks', 'post-commit'),
      ['#!/bin/sh', 'git log -1 --format=%s | grep -q "Apply Nestled" || exit 0', 'git reset -q --hard HEAD~1', ''].join('\n'),
      { mode: 0o755 },
    );

    const result = apply();

    expect(result.status).toBe('blocked');
    expect(result.blocked?.notRolledBack).toMatch(/\(note-1\).* no longer in HEAD's history/);
    expect(entry('note-1')).toBeUndefined();
    expect(readUpgradeLog(repo).template.baselineRelease).toBe('2026.01.0');
  });

  it('still applies normally with a pre-commit hook that touches HEAD', () => {
    writeFileSync(join(repo, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\ngit reset -q --soft HEAD\n', { mode: 0o755 });

    const result = apply();

    expect(result.status).toBe('applied');
    expect(entry('note-1')).toBe('applied');
  });

  it('stops verification at the command that switches branches', () => {
    colleagueBranch();

    const result = apply({ verification: ['git checkout -q colleague', 'echo changed > other.txt', 'false'] });

    expect(result.verification?.map((v) => v.command)).toEqual(['git checkout -q colleague']);
    expect(readFileSync(join(repo, 'other.txt'), 'utf8')).toBe('their work\n');
  });

  it('still rolls back commits a step made on the run branch', () => {
    const start = headCommit();

    const result = apply({ verification: ['git commit -q --allow-empty -m step; false'] });

    expect(result.status).toBe('verification-failed');
    expect(result.blocked?.notRolledBack).toBeUndefined();
    expect(headCommit()).toBe(start);
  });
});

describe('an accepted rollback undoes the outcomes the run decided on', () => {
  it("does not record a package note as not-applicable once the note that removed its dependency is rolled back", () => {
    const pkg = { name: 'consumer', dependencies: { 'example-lib': '^1.0.0' } };
    writeFileSync(join(repo, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
    writeFileSync(join(repo, 'package-lock.json'), '{}\n', 'utf8');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'consume example-lib']);
    patchFor('drop-dep.diff', 'package.json', `${JSON.stringify({ name: 'consumer', dependencies: {} }, null, 2)}\n`);
    writeFileSync(
      manifestFile(),
      [
        'schemaVersion: 1',
        'channels:',
        '  stable: "2026.02.0"',
        'releases:',
        '  - id: "2026.02.0"',
        '    templateCommit: c2',
        '    notes:',
        '      - id: note-1',
        '        title: note-1',
        '        delivery: code-patch',
        '        patch: patches/drop-dep.diff',
        '      - id: note-2',
        '        title: note-2',
        '        delivery: package-release',
        '        packageReleases:',
        '          - name: example-lib',
        '            targetVersion: 2.0.0',
        '',
      ].join('\n'),
      'utf8',
    );
    const binDir = mkdtempSync(join(tmpdir(), 'nestled-bin-'));
    writeFileSync(
      join(binDir, 'npm'),
      '#!/bin/sh\nif [ "$1" = "view" ]; then echo \'"2.0.0"\'; exit 0; fi\nexit 0\n',
      { mode: 0o755 },
    );
    const savedPath = process.env.PATH;
    process.env.PATH = `${binDir}:${savedPath}`;
    try {
      const result = apply({ verification: ['false'] });

      expect(result.status).toBe('verification-failed');
      expect(JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')).dependencies['example-lib']).toBe('^1.0.0');
      expect(entry('note-1')).toBeUndefined();
      expect(entry('note-2')).toBeUndefined();
    } finally {
      process.env.PATH = savedPath;
      rmSync(binDir, { recursive: true, force: true });
    }
  });
});

describe('an unborn repository', () => {
  it('leaves the branch a step switched to alone, ledger included', () => {
    const fresh = mkdtempSync(join(tmpdir(), 'nestled-unborn-'));
    try {
      git(fresh, ['init', '-q', '-b', 'main']);
      git(fresh, ['config', 'user.email', 'test@example.com']);
      git(fresh, ['config', 'user.name', 'Test']);
      git(fresh, ['config', 'commit.gpgsign', 'false']);
      initBaseline(fresh, { at: '2026.01.0', channel: 'stable' });
      writeFileSync(
        join(feedDir, 'patches', 'new.diff'),
        ['diff --git a/new.txt b/new.txt', 'new file mode 100644', '--- /dev/null', '+++ b/new.txt', '@@ -0,0 +1 @@', '+new', ''].join(
          '\n',
        ),
        'utf8',
      );
      writeFeed('2026.02.0', [{ id: '2026.02.0', commit: 'c2', notes: [{ id: 'note-1', patch: 'new.diff' }] }]);

      const result = applyRun(fresh, {
        manifestFile: manifestFile(),
        allowDirty: true,
        branch: 'up',
        verification: [
          "git checkout -q -b other && printf 'theirs\\n' > .nestled/upgrade-log.yaml && git add -A && git commit -qm theirs; false",
        ],
      });

      expect(result.blocked?.notRolledBack).toMatch(/HEAD moved/);
      expect(readFileSync(join(fresh, '.nestled', 'upgrade-log.yaml'), 'utf8')).toBe('theirs\n');
      expect(git(fresh, ['status', '--porcelain']).trim()).toBe('');
    } finally {
      rmSync(fresh, { recursive: true, force: true });
    }
  });
});

describe('apply never overwrites an outcome already in the ledger', () => {
  it('keeps a non-terminal outcome on a note it applies', () => {
    writeFeed('2026.02.0', [{ id: '2026.02.0', commit: 'c2', notes: [{ id: 'note-1', patch: 'hello.diff' }] }]);
    recordByHand({ 'note-1': { status: 'pending-release', notes: 'Waiting on a package publish.' } });

    apply();

    expect(entry('note-1')).toEqual({ status: 'pending-release', notes: 'Waiting on a package publish.' });
  });

  it('keeps an operator outcome on a note whose patch fails', () => {
    divergeHello();
    writeFeed('2026.02.0', [{ id: '2026.02.0', commit: 'c2', notes: [{ id: 'note-1', patch: 'hello.diff' }] }]);
    recordByHand({ 'note-1': { status: 'in-progress', notes: 'Adapting by hand on this branch.' } });

    apply();

    expect(entry('note-1')).toEqual({ status: 'in-progress', notes: 'Adapting by hand on this branch.' });
  });

  it('leaves a terminal outcome as written and applies only the notes without one', () => {
    writeFeed('2026.02.0', [
      {
        id: '2026.02.0',
        commit: 'c2',
        notes: [
          { id: 'note-1', patch: 'hello.diff' },
          { id: 'note-2', patch: 'other.diff' },
        ],
      },
    ]);
    recordByHand({ 'note-1': { status: 'adapted', notes: 'Kept our own greeting.' } });

    apply();

    expect(entry('note-1')).toEqual({ status: 'adapted', notes: 'Kept our own greeting.' });
    expect(readFileSync(join(repo, 'hello.txt'), 'utf8')).toBe('hello\n');
    expect(entry('note-2')).toBe('applied');
  });
});

describe('a note whose patch fails stays pending', () => {
  it('is reported as needing adaptation and not written as blocked', () => {
    divergeHello();
    writeFeed('2026.02.0', [{ id: '2026.02.0', commit: 'c2', notes: [{ id: 'note-1', patch: 'hello.diff' }] }]);

    const result = apply();

    expect(result.status).toBe('blocked');
    expect(result.blocked?.id).toBe('note-1');
    expect(result.blocked?.needsAdaptation).toBe(true);
    expect(result.blocked?.reason).toContain('intent-based adaptation required');
    expect(entry('note-1')).toBeUndefined();
    expect(readUpgradeLog(repo).template.baselineRelease).toBe('2026.01.0');
  });

  it('is offered again on the next run rather than held', () => {
    divergeHello();
    writeFeed('2026.02.0', [{ id: '2026.02.0', commit: 'c2', notes: [{ id: 'note-1', patch: 'hello.diff' }] }]);
    apply();

    const again = apply();

    expect(again.blocked?.reason).toContain('did not apply cleanly');
    expect(entry('note-1')).toBeUndefined();
  });

  it('is not written as blocked when verification fails', () => {
    writeFeed('2026.02.0', [{ id: '2026.02.0', commit: 'c2', notes: [{ id: 'note-1', patch: 'hello.diff' }] }]);

    const result = apply({ verification: ['false'] });

    expect(result.status).toBe('verification-failed');
    expect(entry('note-1')).toBeUndefined();
  });

  it('still respects a note the operator recorded as blocked', () => {
    writeFeed('2026.02.0', [{ id: '2026.02.0', commit: 'c2', notes: [{ id: 'note-1', patch: 'hello.diff' }] }]);
    recordByHand({ 'note-1': { status: 'blocked', notes: 'Held on purpose.' } });
    const start = headCommit();

    const result = apply();

    expect(result.status).toBe('blocked');
    expect(headCommit()).toBe(start);
    expect(readFileSync(join(repo, 'hello.txt'), 'utf8')).toBe('hello\n');
    expect(entry('note-1')).toEqual({ status: 'blocked', notes: 'Held on purpose.' });
  });
});

describe('baseline advancement', () => {
  it('moves past every release whose notes are all terminal, with no commit and no branch change', () => {
    writeFeed('2026.03.0', [
      { id: '2026.02.0', commit: 'c2', notes: [{ id: 'note-1', patch: 'hello.diff' }] },
      { id: '2026.03.0', commit: 'c3', notes: [{ id: 'note-2', patch: 'other.diff' }] },
    ]);
    recordByHand({ 'note-1': { status: 'adapted' }, 'note-2': 'not-applicable' });
    const start = headCommit();

    const result = apply();

    expect(result.status).toBe('up-to-date');
    expect(result.baselineRelease).toBe('2026.03.0');
    const log = readUpgradeLog(repo);
    expect(log.template.baselineRelease).toBe('2026.03.0');
    expect(log.template.lastReviewedCommit).toBe('c3');
    expect(headBranch()).toBe(WORK_BRANCH);
    expect(headCommit()).toBe(start);
    expect(readFileSync(join(repo, 'hello.txt'), 'utf8')).toBe('hello\n');
  });

  it('accepts every terminal outcome', () => {
    const outcomes = ['applied', 'adapted', 'skipped', 'superseded', 'not-applicable'] as const;
    writeFeed(
      '2026.02.0',
      [{ id: '2026.02.0', commit: 'c2', notes: outcomes.map((o) => ({ id: `note-${o}`, patch: 'hello.diff' })) }],
    );
    recordByHand(Object.fromEntries(outcomes.map((o) => [`note-${o}`, o])));

    expect(apply().baselineRelease).toBe('2026.02.0');
  });

  it('stops at the first release with a note that has no terminal outcome', () => {
    writeFeed('2026.03.0', [
      { id: '2026.02.0', commit: 'c2', notes: [{ id: 'note-1', patch: 'hello.diff' }] },
      { id: '2026.03.0', commit: 'c3', notes: [{ id: 'note-2', patch: 'other.diff' }] },
    ]);
    recordByHand({ 'note-1': { status: 'needs-review' }, 'note-2': 'adapted' });

    apply();

    expect(readUpgradeLog(repo).template.baselineRelease).toBe('2026.01.0');
  });

  it('moves past completed releases even when a later note fails to apply', () => {
    divergeHello();
    writeFeed('2026.03.0', [
      { id: '2026.02.0', commit: 'c2', notes: [{ id: 'note-1', patch: 'other.diff' }] },
      { id: '2026.03.0', commit: 'c3', notes: [{ id: 'note-2', patch: 'hello.diff' }] },
    ]);
    recordByHand({ 'note-1': 'adapted' });

    const result = apply();

    expect(result.status).toBe('blocked');
    expect(result.blocked?.id).toBe('note-2');
    const log = readUpgradeLog(repo);
    expect(log.template.baselineRelease).toBe('2026.02.0');
    expect(log.template.lastReviewedCommit).toBe('c2');
    expect(log.upgrades['note-2']).toBeUndefined();
  });

  it('moves past completed releases when a later note is recorded as blocked', () => {
    writeFeed('2026.03.0', [
      { id: '2026.02.0', commit: 'c2', notes: [{ id: 'note-1', patch: 'other.diff' }] },
      { id: '2026.03.0', commit: 'c3', notes: [{ id: 'note-2', patch: 'hello.diff' }] },
    ]);
    recordByHand({ 'note-1': 'skipped', 'note-2': { status: 'blocked', notes: 'Waiting on a decision.' } });

    const result = apply();

    expect(result.status).toBe('blocked');
    expect(readUpgradeLog(repo).template.baselineRelease).toBe('2026.02.0');
  });

  it('moves past a release it completes itself, on the current branch', () => {
    writeFeed('2026.03.0', [
      { id: '2026.02.0', commit: 'c2', notes: [{ id: 'note-1', patch: 'other.diff' }] },
      { id: '2026.03.0', commit: 'c3', notes: [{ id: 'note-2', patch: 'hello.diff' }] },
    ]);
    recordByHand({ 'note-1': 'adapted' });

    const result = apply();

    expect(result.status).toBe('applied');
    expect(result.baselineRelease).toBe('2026.03.0');
    expect(entry('note-2')).toBe('applied');
    expect(headBranch()).toBe(WORK_BRANCH);
  });
});
