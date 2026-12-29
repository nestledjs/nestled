import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { applyRun } from './apply';
import { initBaseline, readUpgradeLog, writeUpgradeLog } from './baseline';
import { run } from './cli';
import { parse } from 'yaml';

function git(cwd: string, args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if ((result.status ?? 1) !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout ?? '';
}

let repo: string;
let feedDir: string;
let binDir: string;
let savedPath: string | undefined;
let savedCI: string | undefined;
/** Outside the repo: one line per `pnpm install`, and per verification run. */
let installLog: string;
let verifyLog: string;

const manifestFile = () => join(feedDir, 'manifest.yaml');
const verify = () => [`echo ran >> "${verifyLog}"`];
const count = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).length : 0);

function writePkg(rel: string, pkg: Record<string, unknown>): void {
  const file = join(repo, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`);
}

function readPkg(rel: string): Record<string, any> {
  return JSON.parse(readFileSync(join(repo, rel), 'utf8'));
}

function commitAll(message: string): void {
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', message]);
}

interface ReleaseSpec {
  id: string;
  stack?: Record<string, string>;
  notes?: string[];
}

function writeFeed(ceiling: string, releases: ReleaseSpec[]): void {
  const lines = ['schemaVersion: 1', 'channels:', `  stable: "${ceiling}"`, 'releases:'];
  for (const release of releases) {
    lines.push(`  - id: "${release.id}"`, '    templateCommit: abc123');
    if (release.stack) {
      lines.push('    stack:');
      for (const [name, version] of Object.entries(release.stack)) lines.push(`      "${name}": "${version}"`);
    }
    lines.push(...(release.notes?.length ? ['    notes:', ...release.notes] : ['    notes: []']));
  }
  writeFileSync(manifestFile(), lines.join('\n'), 'utf8');
}

/** A code-patch note changing hello.txt to `contents`. */
function patchNote(id: string, file: string, contents: string, review?: string): string[] {
  writeFileSync(join(repo, 'hello.txt'), contents, 'utf8');
  const diff = git(repo, ['diff', '--', 'hello.txt']);
  git(repo, ['checkout', '--', 'hello.txt']);
  writeFileSync(join(feedDir, 'patches', file), diff, 'utf8');
  return [
    `      - id: ${id}`,
    `        title: Note ${id}`,
    '        delivery: code-patch',
    `        patch: patches/${file}`,
    ...(review ? [`        review: ${review}`] : []),
  ];
}

/** A code-patch note whose patch cannot apply: its context names a line hello.txt does not have. */
function badNote(id: string, file: string): string[] {
  writeFileSync(join(repo, 'hello.txt'), 'hello world\n', 'utf8');
  const diff = git(repo, ['diff', '--', 'hello.txt']).replace(/^index .*\n/m, '').replace('-hello', '-not what is there').replace('+hello world', '+from the template');
  git(repo, ['checkout', '--', 'hello.txt']);
  writeFileSync(join(feedDir, 'patches', file), diff, 'utf8');
  return [`      - id: ${id}`, `        title: Note ${id}`, '        delivery: code-patch', `        patch: patches/${file}`];
}

/** A package-release note raising `name` to `version`; `npm view` is stubbed to find it published. */
function packageNote(id: string, name: string, version: string): string[] {
  writeFileSync(join(binDir, 'npm'), `#!/bin/sh\nif [ "$1" = "view" ]; then echo '"${version}"'; exit 0; fi\nexit 0\n`, {
    mode: 0o755,
  });
  return [
    `      - id: ${id}`,
    `        title: Note ${id}`,
    '        delivery: package-release',
    '        packageReleases:',
    `          - name: "${name}"`,
    `            targetVersion: "${version}"`,
  ];
}

const STACK = { react: '19.3.0', 'react-dom': '19.3.0' };

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'nestled-stack-repo-'));
  feedDir = mkdtempSync(join(tmpdir(), 'nestled-stack-feed-'));
  binDir = mkdtempSync(join(tmpdir(), 'nestled-stack-bin-'));
  mkdirSync(join(feedDir, 'patches'));
  installLog = join(binDir, 'install.log');
  verifyLog = join(binDir, 'verify.log');
  // A stand-in pnpm: `install` notes the call outside the repo and rewrites the lockfile, as a real
  // install would; `FAIL_INSTALL` makes it fail.
  writeFileSync(
    join(binDir, 'pnpm'),
    [
      '#!/bin/sh',
      'if [ "$1" = "install" ]; then',
      `  echo install >> "${installLog}"`,
      // As pnpm does: under CI the lockfile is frozen unless the install says otherwise.
      '  if [ "$CI" = "true" ] && [ "$2" != "--no-frozen-lockfile" ]; then echo "ERR_PNPM_OUTDATED_LOCKFILE" >&2; exit 1; fi',
      '  if [ -n "$COMMIT_ON_INSTALL" ]; then echo stray > stray.txt; git add stray.txt; git commit -qm stray; fi',
      '  if [ -n "$FAIL_INSTALL" ]; then echo "install exploded" >&2; exit 1; fi',
      '  echo "# installed" >> pnpm-lock.yaml',
      '  exit 0',
      'fi',
      'exit 1',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  savedPath = process.env.PATH;
  process.env.PATH = `${binDir}:${savedPath}`;
  delete process.env.FAIL_INSTALL;
  delete process.env.COMMIT_ON_INSTALL;
  savedCI = process.env.CI;
  delete process.env.CI;

  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.email', 'test@example.com']);
  git(repo, ['config', 'user.name', 'Test']);
  git(repo, ['config', 'commit.gpgsign', 'false']);
  writeFileSync(join(repo, 'hello.txt'), 'hello\n');
  writePkg('package.json', { name: 'project-a', dependencies: { react: '^19.0.0', lodash: '^4.17.0' } });
  writePkg('apps/web/package.json', { name: 'web', dependencies: { 'react-dom': '^19.0.0' } });
  writePkg('libs/ui/package.json', { name: 'ui', dependencies: { shared: 'workspace:*' } });
  writeFileSync(join(repo, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
  commitAll('init');
  initBaseline(repo, { at: '2026.01.0', channel: 'stable' });
  commitAll('baseline');
});

afterEach(() => {
  process.env.PATH = savedPath;
  if (savedCI === undefined) delete process.env.CI;
  else process.env.CI = savedCI;
  delete process.env.FAIL_INSTALL;
  delete process.env.COMMIT_ON_INSTALL;
  vi.restoreAllMocks();
  for (const path of [repo, feedDir, binDir]) rmSync(path, { recursive: true, force: true });
});

describe('apply: stack sync', () => {
  it('aligns declared stack packages when up to date, then installs, commits, verifies and records once', () => {
    initBaseline(repo, { at: '2026.02.0' });
    commitAll('at release');
    writeFeed('2026.02.0', [{ id: '2026.02.0', stack: { ...STACK, mjml: '5.1.0', '@types/react': '19.3.1' } }]);

    const result = applyRun(repo, { manifestFile: manifestFile(), verification: verify() });

    expect(result.status).toBe('applied');
    expect(result.applied).toEqual([]);
    expect(result.stack).toEqual({
      release: '2026.02.0',
      changed: ['react@^19.0.0→19.3.0', 'react-dom@^19.0.0→19.3.0'],
      stackFile: '.nestled/stack.yaml',
    });
    expect(readPkg('package.json').dependencies).toEqual({ react: '19.3.0', lodash: '^4.17.0' });
    expect(readPkg('apps/web/package.json').dependencies).toEqual({ 'react-dom': '19.3.0' });
    // never added where absent; workspace: left alone
    expect(readPkg('package.json').dependencies.mjml).toBeUndefined();
    expect(readPkg('libs/ui/package.json').dependencies).toEqual({ shared: 'workspace:*' });
    expect(count(installLog)).toBe(1);
    expect(count(verifyLog)).toBe(1);
    // one commit, holding the manifests and the lockfile, on the checked-out branch
    expect(git(repo, ['log', '-1', '--format=%s']).trim()).toBe('Sync Nestled stack to release 2026.02.0');
    expect(git(repo, ['show', '--name-only', '--format=', 'HEAD']).trim().split('\n').sort()).toEqual([
      'apps/web/package.json',
      'package.json',
      'pnpm-lock.yaml',
    ]);
    const log = readUpgradeLog(repo);
    expect(log.stack).toMatchObject({ release: '2026.02.0', changed: result.stack?.changed });
    expect(Date.parse(log.stack?.syncedAt ?? '')).not.toBeNaN();
    expect(git(repo, ['status', '--porcelain', '--', ':!.nestled']).trim()).toBe('');
  });

  it('changes nothing, installs nothing and runs no verification when already aligned', () => {
    writePkg('package.json', { name: 'project-a', dependencies: { react: '19.3.0' } });
    writePkg('apps/web/package.json', { name: 'web', dependencies: { 'react-dom': '19.3.0' } });
    initBaseline(repo, { at: '2026.02.0' });
    commitAll('aligned');
    const head = git(repo, ['rev-parse', 'HEAD']);
    const ledger = readFileSync(join(repo, '.nestled', 'upgrade-log.yaml'), 'utf8');
    writeFeed('2026.02.0', [{ id: '2026.02.0', stack: STACK }]);

    const result = applyRun(repo, { manifestFile: manifestFile(), verification: verify() });

    expect(result.status).toBe('up-to-date');
    expect(result.stack).toEqual({ release: '2026.02.0', changed: [], stackFile: '.nestled/stack.yaml' });
    expect(count(installLog)).toBe(0);
    expect(count(verifyLog)).toBe(0);
    expect(git(repo, ['rev-parse', 'HEAD'])).toBe(head);
    // bookkeeping only: the stack record names the release the project is aligned with, nothing moved
    const log = readUpgradeLog(repo);
    expect(log.template).toEqual(parse(ledger).template);
    expect(log.stack).toMatchObject({ release: '2026.02.0', changed: [] });
    expect(parse(readFileSync(join(repo, '.nestled', 'stack.yaml'), 'utf8'))).toEqual({ schemaVersion: 1, packages: STACK });
    // and a second run rewrites nothing
    const after = readFileSync(join(repo, '.nestled', 'upgrade-log.yaml'), 'utf8');
    applyRun(repo, { manifestFile: manifestFile(), verification: verify() });
    expect(readFileSync(join(repo, '.nestled', 'upgrade-log.yaml'), 'utf8')).toBe(after);
  });

  it('still works with a manifest whose releases carry no stack', () => {
    writeFeed('2026.02.0', [{ id: '2026.02.0', notes: patchNote('note-1', 'one.diff', 'hello world\n') }]);
    const result = applyRun(repo, { manifestFile: manifestFile(), verification: verify() });
    expect(result.status).toBe('applied');
    expect(result.stack).toBeUndefined();
    expect(readPkg('package.json').dependencies.react).toBe('^19.0.0');
    expect(count(installLog)).toBe(0);
    expect(readUpgradeLog(repo).stack).toBeUndefined();

    // ...and when up to date
    const again = applyRun(repo, { manifestFile: manifestFile(), verification: verify() });
    expect(again.status).toBe('up-to-date');
    expect(again.stack).toBeUndefined();
  });

  it('after applying notes, aligns with the stack of the newest release applied, in its own commit', () => {
    writeFeed('2026.03.0', [
      { id: '2026.02.0', stack: { react: '19.2.0' }, notes: patchNote('note-1', 'one.diff', 'hello world\n') },
      { id: '2026.03.0', stack: STACK, notes: [] },
    ]);

    const result = applyRun(repo, { manifestFile: manifestFile(), verification: verify() });

    expect(result.status).toBe('applied');
    expect(result.applied.map((n) => n.id)).toEqual(['note-1']);
    expect(result.stack?.release).toBe('2026.03.0');
    expect(readPkg('package.json').dependencies.react).toBe('19.3.0');
    expect(git(repo, ['log', '-2', '--format=%s']).trim().split('\n')).toEqual([
      'Sync Nestled stack to release 2026.03.0',
      'Apply Nestled upgrade note-1',
    ]);
    expect(count(verifyLog)).toBe(1);
    const log = readUpgradeLog(repo);
    expect(log.template.baselineRelease).toBe('2026.03.0');
    expect(log.upgrades['note-1']).toBe('applied');
    expect(log.stack?.release).toBe('2026.03.0');
  });

  it('holds at a needs-review note, aligning only with the release the baseline stays at', () => {
    initBaseline(repo, { at: '2026.02.0' });
    commitAll('at release');
    writeFeed('2026.03.0', [
      { id: '2026.02.0', stack: { react: '19.2.0' } },
      { id: '2026.03.0', stack: STACK, notes: patchNote('note-r', 'r.diff', 'hello world\n', 'Check it by hand.') },
    ]);

    const result = applyRun(repo, { manifestFile: manifestFile(), verification: verify() });

    expect(result.status).toBe('needs-review');
    expect(result.baselineRelease).toBe('2026.02.0');
    expect(result.stack?.release).toBe('2026.02.0');
    expect(readPkg('package.json').dependencies.react).toBe('19.2.0');
    // react-dom is not in 2026.02.0's stack
    expect(readPkg('apps/web/package.json').dependencies['react-dom']).toBe('^19.0.0');
  });

  it('honours whole-project and path-scoped exceptions from the upgrade log', () => {
    writePkg('apps/mobile/package.json', { name: 'mobile', dependencies: { react: '19.1.0', 'react-dom': '19.1.0' } });
    const log = readUpgradeLog(repo);
    log.template.baselineRelease = '2026.02.0';
    writeUpgradeLog(repo, log);
    const ledger = join(repo, '.nestled', 'upgrade-log.yaml');
    writeFileSync(
      ledger,
      `${readFileSync(ledger, 'utf8')}stackExceptions:\n  react-dom:\n    version: 19.1.0\n    paths: [apps/mobile]\n    reason: Expo pins it.\n  react:\n    reason: Held everywhere for now.\n`,
    );
    commitAll('exceptions');
    writeFeed('2026.02.0', [{ id: '2026.02.0', stack: STACK }]);

    const result = applyRun(repo, { manifestFile: manifestFile(), verification: verify() });

    expect(result.stack?.changed).toEqual(['react-dom@^19.0.0→19.3.0']);
    expect(readPkg('package.json').dependencies.react).toBe('^19.0.0');
    expect(readPkg('apps/mobile/package.json').dependencies).toEqual({ react: '19.1.0', 'react-dom': '19.1.0' });
    expect(readPkg('apps/web/package.json').dependencies['react-dom']).toBe('19.3.0');
    expect(readUpgradeLog(repo).stackExceptions?.react?.reason).toBe('Held everywhere for now.');
  });

  it('reports, rather than refuses, a stack sync it cannot run on a dirty tree when up to date', () => {
    initBaseline(repo, { at: '2026.02.0' });
    commitAll('at release');
    writeFileSync(join(repo, 'hello.txt'), 'local edit\n');
    writeFeed('2026.02.0', [{ id: '2026.02.0', stack: STACK }]);

    const result = applyRun(repo, { manifestFile: manifestFile(), verification: verify() });

    expect(result.status).toBe('up-to-date');
    expect(result.stack?.skipped).toMatch(/uncommitted changes/);
    expect(result.stack?.wouldChange).toEqual(['react@^19.0.0→19.3.0', 'react-dom@^19.0.0→19.3.0']);
    expect(readPkg('package.json').dependencies.react).toBe('^19.0.0');
    expect(count(installLog)).toBe(0);
  });

  it('rolls the whole run back when the install fails, and records no stack sync', () => {
    writeFeed('2026.02.0', [{ id: '2026.02.0', stack: STACK, notes: patchNote('note-1', 'one.diff', 'hello world\n') }]);
    const head = git(repo, ['rev-parse', 'HEAD']);
    process.env.FAIL_INSTALL = '1';

    const result = applyRun(repo, { manifestFile: manifestFile(), verification: verify() });

    expect(result.status).toBe('blocked');
    expect(result.blocked?.id).toBe('stack sync (release 2026.02.0)');
    expect(result.blocked?.reason).toMatch(/stackExceptions/);
    expect(result.blocked?.output).toMatch(/install exploded/);
    expect(git(repo, ['rev-parse', 'HEAD'])).toBe(head);
    expect(readPkg('package.json').dependencies.react).toBe('^19.0.0');
    expect(readFileSync(join(repo, 'hello.txt'), 'utf8')).toBe('hello\n');
    expect(git(repo, ['status', '--porcelain', '--', ':!.nestled']).trim()).toBe('');
    const log = readUpgradeLog(repo);
    expect(log.stack).toBeUndefined();
    expect(log.upgrades['note-1']).toBeUndefined();
    expect(count(verifyLog)).toBe(0);
  });

  it('rolls the stack sync back when verification fails', () => {
    initBaseline(repo, { at: '2026.02.0' });
    commitAll('at release');
    const head = git(repo, ['rev-parse', 'HEAD']);
    writeFeed('2026.02.0', [{ id: '2026.02.0', stack: STACK }]);

    const result = applyRun(repo, { manifestFile: manifestFile(), verification: ['exit 3'] });

    expect(result.status).toBe('verification-failed');
    expect(git(repo, ['rev-parse', 'HEAD'])).toBe(head);
    expect(readPkg('package.json').dependencies.react).toBe('^19.0.0');
    expect(readFileSync(join(repo, 'pnpm-lock.yaml'), 'utf8')).toBe("lockfileVersion: '9.0'\n");
    expect(readUpgradeLog(repo).stack).toBeUndefined();
  });
});

describe('apply: overrides of stack packages', () => {
  it('aligns an exact-version override and reports the ones it leaves alone', () => {
    writePkg('package.json', {
      name: 'project-a',
      dependencies: { react: '^19.0.0' },
      pnpm: { overrides: { react: '19.0.0', 'react-dom': '^19.0.0', 'foo>react': '18.2.0', lodash: '4.17.21' } },
    });
    initBaseline(repo, { at: '2026.02.0' });
    commitAll('overrides');
    writeFeed('2026.02.0', [{ id: '2026.02.0', stack: STACK }]);

    const result = applyRun(repo, { manifestFile: manifestFile(), verification: verify() });

    expect(result.status).toBe('applied');
    expect(readPkg('package.json').pnpm.overrides).toEqual({
      react: '19.3.0',
      'react-dom': '^19.0.0',
      'foo>react': '18.2.0',
      lodash: '4.17.21',
    });
    expect(result.stack?.changed).toEqual(['react@^19.0.0→19.3.0', 'react@19.0.0→19.3.0', 'react-dom@^19.0.0→19.3.0']);
    expect(result.stack?.overridesSkipped).toEqual([
      'package.json pnpm.overrides react-dom (^19.0.0): the value is not an exact version; left alone',
      'package.json pnpm.overrides foo>react (18.2.0): the key has a selector; left alone',
    ]);
  });

  it('aligns an override even when no dependency field changes', () => {
    writePkg('package.json', { name: 'project-a', dependencies: { react: '19.3.0' }, overrides: { react: '19.0.0' } });
    writePkg('apps/web/package.json', { name: 'web', dependencies: { 'react-dom': '19.3.0' } });
    initBaseline(repo, { at: '2026.02.0' });
    commitAll('npm overrides');
    writeFeed('2026.02.0', [{ id: '2026.02.0', stack: STACK }]);

    const result = applyRun(repo, { manifestFile: manifestFile(), verification: verify() });

    expect(result.stack?.changed).toEqual(['react@19.0.0→19.3.0']);
    expect(readPkg('package.json').overrides).toEqual({ react: '19.3.0' });
    expect(count(installLog)).toBe(1);
  });
});

describe('apply: installs and verification', () => {
  it('installs without a frozen lockfile under CI=true', () => {
    initBaseline(repo, { at: '2026.02.0' });
    commitAll('at release');
    writeFeed('2026.02.0', [{ id: '2026.02.0', stack: STACK }]);
    process.env.CI = 'true';

    const result = applyRun(repo, { manifestFile: manifestFile(), verification: verify() });

    expect(result.status).toBe('applied');
    expect(readPkg('package.json').dependencies.react).toBe('19.3.0');
    expect(readFileSync(join(repo, 'pnpm-lock.yaml'), 'utf8')).toContain('# installed');
  });

  function actionlintNote(): string[] {
    return [...patchNote('note-ci', 'ci.diff', 'hello world\n'), '        verification:', '          - actionlint .github/workflows/ci.yml'];
  }

  it('skips an actionlint verification with a warning when actionlint is not installed', () => {
    process.env.PATH = (process.env.PATH ?? '')
      .split(':')
      .filter((dir) => !existsSync(join(dir, 'actionlint')))
      .join(':');
    writeFeed('2026.02.0', [{ id: '2026.02.0', notes: actionlintNote() }]);
    const warnings: string[] = [];
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => void warnings.push(args.join(' ')));

    const code = run(['apply', '--project', repo, '--manifest', manifestFile()]);

    expect(code).toBe(0);
    expect(readUpgradeLog(repo).upgrades['note-ci']).toBe('applied');
    expect(warnings.join('\n')).toMatch(/Verification skipped: actionlint \.github\/workflows\/ci\.yml: actionlint is not installed/);
  });

  it('still runs actionlint when it is installed, and fails on what it finds', () => {
    writeFileSync(join(binDir, 'actionlint'), '#!/bin/sh\necho "ci.yml:1:1: bad" ; exit 1\n', { mode: 0o755 });
    writeFeed('2026.02.0', [{ id: '2026.02.0', notes: actionlintNote() }]);

    const result = applyRun(repo, { manifestFile: manifestFile() });

    expect(result.status).toBe('verification-failed');
    expect(result.verification?.[0]).toMatchObject({ command: 'actionlint .github/workflows/ci.yml', status: 1 });
    expect(result.verification?.[0].skipped).toBeUndefined();
  });
});

describe('apply: .nestled/stack.yaml', () => {
  it('writes the stack of the release it aligned with, in the template stack file format', () => {
    writeFeed('2026.02.0', [{ id: '2026.02.0', stack: { '@types/react': '19.3.1', ...STACK } }]);

    const result = applyRun(repo, { manifestFile: manifestFile(), verification: verify() });

    expect(result.stack?.stackFile).toBe('.nestled/stack.yaml');
    const text = readFileSync(join(repo, '.nestled', 'stack.yaml'), 'utf8');
    expect(text).toMatch(/^# The Nestled stack this project is aligned with: release 2026\.02\.0/);
    expect(parse(text)).toEqual({ schemaVersion: 1, packages: { '@types/react': '19.3.1', ...STACK } });
    // bookkeeping, like the ledger: left for the operator to commit
    expect(git(repo, ['status', '--porcelain', '--', '.nestled/stack.yaml']).trim()).toBe('?? .nestled/stack.yaml');
  });

  it('is not written when the stack sync is rolled back', () => {
    initBaseline(repo, { at: '2026.02.0' });
    commitAll('at release');
    writeFeed('2026.02.0', [{ id: '2026.02.0', stack: STACK }]);

    const result = applyRun(repo, { manifestFile: manifestFile(), verification: ['exit 3'] });

    expect(result.status).toBe('verification-failed');
    expect(existsSync(join(repo, '.nestled', 'stack.yaml'))).toBe(false);
  });
});

describe('apply: a note that needs adaptation', () => {
  it('keeps the notes before it and the stack sync, records them, and exits non-zero', () => {
    writeFeed('2026.03.0', [
      { id: '2026.02.0', stack: STACK, notes: patchNote('note-1', 'one.diff', 'hello world\n') },
      { id: '2026.03.0', stack: { ...STACK, react: '19.4.0' }, notes: badNote('note-2', 'two.diff') },
    ]);
    const start = git(repo, ['rev-parse', 'HEAD']).trim();
    const errors: string[] = [];
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => void errors.push(args.join(' ')));

    const code = run(['apply', '--project', repo, '--manifest', manifestFile(), '--verify', `echo ran >> "${verifyLog}"`]);
    vi.restoreAllMocks();

    expect(code).toBe(1);
    expect(errors.join('\n')).toContain('Needs adaptation: note-2');
    expect(errors.join('\n')).toContain('Kept 1 note(s) that applied cleanly');
    expect(git(repo, ['log', `${start}..HEAD`, '--format=%s']).trim().split('\n')).toEqual([
      'Sync Nestled stack to release 2026.02.0',
      'Apply Nestled upgrade note-1',
    ]);
    expect(readFileSync(join(repo, 'hello.txt'), 'utf8')).toBe('hello world\n');
    expect(readPkg('package.json').dependencies.react).toBe('19.3.0');
    expect(git(repo, ['status', '--porcelain', '--', ':!.nestled']).trim()).toBe('');
    expect(count(verifyLog)).toBe(1);
    const log = readUpgradeLog(repo);
    expect(log.template.baselineRelease).toBe('2026.02.0');
    expect(log.upgrades['note-1']).toBe('applied');
    expect(log.upgrades['note-2']).toBeUndefined();
    expect(log.stack?.release).toBe('2026.02.0');
    expect(parse(readFileSync(join(repo, '.nestled', 'stack.yaml'), 'utf8')).packages).toEqual(STACK);
  });

  it('keeps the stack sync when the very first note needs adaptation', () => {
    initBaseline(repo, { at: '2026.02.0' });
    commitAll('at release');
    writeFeed('2026.03.0', [
      { id: '2026.02.0', stack: STACK },
      { id: '2026.03.0', stack: STACK, notes: badNote('note-x', 'x.diff') },
    ]);

    const result = applyRun(repo, { manifestFile: manifestFile(), verification: verify() });

    expect(result.status).toBe('blocked');
    expect(result.blocked).toMatchObject({ id: 'note-x', needsAdaptation: true, keptEarlier: true });
    expect(result.applied).toEqual([]);
    expect(result.stack?.release).toBe('2026.02.0');
    expect(git(repo, ['log', '-1', '--format=%s']).trim()).toBe('Sync Nestled stack to release 2026.02.0');
    expect(readUpgradeLog(repo).stack?.release).toBe('2026.02.0');
    expect(readFileSync(join(repo, 'hello.txt'), 'utf8')).toBe('hello\n');
  });

  it('keeps the notes before a note in a forked area', () => {
    writeFeed('2026.02.0', [
      {
        id: '2026.02.0',
        notes: [...patchNote('note-1', 'one.diff', 'hello world\n'), ...badNote('note-f', 'f.diff'), '        area: billing'],
      },
    ]);

    const result = applyRun(repo, { manifestFile: manifestFile(), verification: verify(), forkedAreas: ['billing'] });

    expect(result.status).toBe('blocked');
    expect(result.blocked).toMatchObject({ id: 'note-f', needsAdaptation: true, keptEarlier: true });
    expect(result.blocked?.reason).toMatch(/forked/);
    expect(result.applied.map((note) => note.id)).toEqual(['note-1']);
    expect(readUpgradeLog(repo).upgrades['note-1']).toBe('applied');
  });

  it('takes out a failed package bump completely: manifests and lockfile back as the last kept commit has them', () => {
    writeFeed('2026.02.0', [
      { id: '2026.02.0', notes: [...patchNote('note-1', 'one.diff', 'hello world\n'), ...packageNote('note-2', 'react', '19.3.0')] },
    ]);
    process.env.FAIL_INSTALL = '1';

    const result = applyRun(repo, { manifestFile: manifestFile(), verification: verify() });

    expect(result.status).toBe('blocked');
    expect(result.blocked).toMatchObject({ id: 'note-2', keptEarlier: true });
    expect(result.applied.map((note) => note.id)).toEqual(['note-1']);
    expect(readPkg('package.json').dependencies.react).toBe('^19.0.0');
    expect(readFileSync(join(repo, 'pnpm-lock.yaml'), 'utf8')).toBe("lockfileVersion: '9.0'\n");
    expect(git(repo, ['status', '--porcelain', '--', ':!.nestled']).trim()).toBe('');
  });

  it('rolls the whole run back when the failed note cannot be taken out cleanly', () => {
    writeFeed('2026.02.0', [
      { id: '2026.02.0', notes: [...patchNote('note-1', 'one.diff', 'hello world\n'), ...packageNote('note-2', 'react', '19.3.0')] },
    ]);
    const start = git(repo, ['rev-parse', 'HEAD']).trim();
    // The failing install also commits: HEAD is no longer where note-1 left it.
    process.env.FAIL_INSTALL = '1';
    process.env.COMMIT_ON_INSTALL = '1';

    const result = applyRun(repo, { manifestFile: manifestFile(), verification: verify() });

    expect(result.status).toBe('blocked');
    expect(result.blocked?.id).toBe('note-2');
    expect(result.blocked?.keptEarlier).toBeUndefined();
    expect(result.applied).toEqual([]);
    expect(git(repo, ['rev-parse', 'HEAD']).trim()).toBe(start);
    expect(readFileSync(join(repo, 'hello.txt'), 'utf8')).toBe('hello\n');
    expect(existsSync(join(repo, 'stray.txt'))).toBe(false);
    expect(readUpgradeLog(repo).upgrades['note-1']).toBeUndefined();
  });
});

describe('nestled-update stack and status', () => {
  function captureLog(fn: () => number): { code: number; out: string } {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => void lines.push(args.join(' ')));
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => void lines.push(args.join(' ')));
    const code = fn();
    vi.restoreAllMocks();
    return { code, out: lines.join('\n') };
  }

  beforeEach(() => {
    writePkg('apps/mobile/package.json', { name: 'mobile', dependencies: { react: '19.1.0' } });
    writeFileSync(
      join(repo, 'pnpm-lock.yaml'),
      [
        "lockfileVersion: '9.0'",
        'importers:',
        '  .:',
        '    dependencies:',
        '      react: { specifier: ^19.0.0, version: 19.2.0 }',
        '  apps/web:',
        '    dependencies:',
        '      react-dom: { specifier: ^19.0.0, version: 19.3.0(react@19.3.0) }',
      ].join('\n'),
    );
    const ledger = join(repo, '.nestled', 'upgrade-log.yaml');
    writeFileSync(
      ledger,
      `${readFileSync(ledger, 'utf8')}stackExceptions:\n  react:\n    version: 19.1.0\n    paths: [apps/mobile]\n    reason: Expo pins React.\n`,
    );
    commitAll('drift');
    writeFeed('2026.02.0', [{ id: '2026.02.0', stack: STACK }]);
  });

  it('`stack` prints each drifted entry, with declared and resolved versions, and the exceptions', () => {
    const { code, out } = captureLog(() => run(['stack', '--project', repo, '--manifest', manifestFile()]));
    expect(code).toBe(0);
    expect(out).toContain('stack: release 2026.02.0 (2 packages; resolved from pnpm-lock.yaml)');
    expect(out).toContain('package.json react: declared ^19.0.0, resolved 19.2.0; expected 19.3.0');
    expect(out).toContain('apps/web/package.json react-dom: declared ^19.0.0, resolved 19.3.0; expected 19.3.0');
    expect(out).not.toContain('apps/mobile/package.json react');
    expect(out).toContain('react at 19.1.0 in apps/mobile — Expo pins React.');
    // read-only
    expect(git(repo, ['status', '--porcelain']).trim()).toBe('');
  });

  it('`status` prints the same drift, and still works when the feed is unavailable', () => {
    const withFeed = captureLog(() => run(['status', '--project', repo, '--manifest', manifestFile()]));
    expect(withFeed.code).toBe(0);
    expect(withFeed.out).toContain('2 entries differ');

    const offline = captureLog(() => run(['status', '--project', repo]));
    expect(offline.code).toBe(0);
    expect(offline.out).toMatch(/stack: +\(feed unavailable/);
  });

  it('`stack` says so when the release carries no stack', () => {
    writeFeed('2026.02.0', [{ id: '2026.02.0' }]);
    const { code, out } = captureLog(() => run(['stack', '--project', repo, '--manifest', manifestFile()]));
    expect(code).toBe(0);
    expect(out).toContain('carries no stack');
  });

  it('`stack` refuses options it does not know', () => {
    const { code, out } = captureLog(() => run(['stack', '--project', repo, '--fix']));
    expect(code).toBe(1);
    expect(out).toContain('Unknown option for stack: --fix');
  });
});

describe('apply: .nestled/stack.yaml is written before verification', () => {
  it("lets a verification that reads it (the template's check-stack) see the release being applied", () => {
    initBaseline(repo, { at: '2026.01.0' });
    mkdirSync(join(repo, '.nestled'), { recursive: true });
    writeFileSync(join(repo, '.nestled', 'stack.yaml'), 'schemaVersion: 1\npackages:\n  react: 19.2.0\n');
    commitAll('aligned with an older release');
    writeFeed('2026.02.0', [{ id: '2026.02.0', stack: STACK }]);

    const result = applyRun(repo, {
      manifestFile: manifestFile(),
      verification: [`grep -q 'react: 19.3.0' .nestled/stack.yaml && grep -q '"react": "19.3.0"' package.json`],
    });

    expect(result.status).toBe('applied');
    expect(result.stack?.changed).toEqual(['react@^19.0.0→19.3.0', 'react-dom@^19.0.0→19.3.0']);
    expect(parse(readFileSync(join(repo, '.nestled', 'stack.yaml'), 'utf8')).packages).toEqual(STACK);
  });

  it('puts the previous stack file back when verification fails', () => {
    initBaseline(repo, { at: '2026.01.0' });
    mkdirSync(join(repo, '.nestled'), { recursive: true });
    const previous = 'schemaVersion: 1\npackages:\n  react: 19.2.0\n';
    writeFileSync(join(repo, '.nestled', 'stack.yaml'), previous);
    commitAll('aligned with an older release');
    writeFeed('2026.02.0', [{ id: '2026.02.0', stack: STACK, notes: patchNote('note-1', 'one.diff', 'hello world\n') }]);

    const result = applyRun(repo, { manifestFile: manifestFile(), verification: ['exit 3'] });

    expect(result.status).toBe('verification-failed');
    expect(readFileSync(join(repo, '.nestled', 'stack.yaml'), 'utf8')).toBe(previous);
    expect(git(repo, ['status', '--porcelain']).trim()).toBe('');
  });
});

describe('apply: a rolled-back run leaves the ledger exactly as it was', () => {
  function seedLedger(): string {
    const ledger = join(repo, '.nestled', 'upgrade-log.yaml');
    writeFileSync(
      ledger,
      [
        'template:',
        '  channel: stable',
        '  baselineRelease: 2026.01.0  # where the project is',
        '  lastReviewedCommit: aaa111',
        'upgrades:',
        '  note-0: adapted',
        'stack:',
        '  release: 2026.01.0',
        '  syncedAt: 2026-01-01T00:00:00.000Z',
        '  changed: []',
        '',
      ].join('\n'),
    );
    commitAll('ledger');
    return readFileSync(ledger, 'utf8');
  }

  it('after a stack-only sync for a release with no notes fails verification', () => {
    const before = seedLedger();
    writeFeed('2026.02.0', [{ id: '2026.02.0', stack: STACK }]);

    const result = applyRun(repo, { manifestFile: manifestFile(), verification: ['exit 3'] });

    expect(result.status).toBe('verification-failed');
    expect(result.baselineRelease).toBe('2026.01.0');
    expect(readFileSync(join(repo, '.nestled', 'upgrade-log.yaml'), 'utf8')).toBe(before);
    expect(existsSync(join(repo, '.nestled', 'stack.yaml'))).toBe(false);
    expect(readPkg('package.json').dependencies.react).toBe('^19.0.0');
  });

  it('after applying notes across releases fails verification', () => {
    const before = seedLedger();
    writeFeed('2026.03.0', [
      { id: '2026.02.0', notes: patchNote('note-1', 'one.diff', 'hello world\n') },
      { id: '2026.03.0', stack: STACK, notes: [] },
    ]);

    const result = applyRun(repo, { manifestFile: manifestFile(), verification: ['exit 3'] });

    expect(result.status).toBe('verification-failed');
    expect(readFileSync(join(repo, '.nestled', 'upgrade-log.yaml'), 'utf8')).toBe(before);
    const log = readUpgradeLog(repo);
    expect(log.template.baselineRelease).toBe('2026.01.0');
    expect(log.template.lastReviewedCommit).toBe('aaa111');
    expect(log.upgrades['note-1']).toBeUndefined();
    expect(log.stack?.release).toBe('2026.01.0');
  });

  it('after the stack install fails', () => {
    const before = seedLedger();
    writeFeed('2026.02.0', [{ id: '2026.02.0', stack: STACK, notes: patchNote('note-1', 'one.diff', 'hello world\n') }]);
    process.env.FAIL_INSTALL = '1';

    const result = applyRun(repo, { manifestFile: manifestFile(), verification: verify() });

    expect(result.status).toBe('blocked');
    expect(readFileSync(join(repo, '.nestled', 'upgrade-log.yaml'), 'utf8')).toBe(before);
  });
});

describe('apply: several releases behind', () => {
  it('never moves a package down to an intermediate release stack that a later release raises', () => {
    writePkg('package.json', { name: 'project-a', dependencies: { react: '^19.0.0', stripe: '22.1.1' } });
    writePkg('libs/shared/billing/package.json', { name: 'billing', dependencies: { stripe: '22.1.1' } });
    commitAll('stripe');
    writeFeed('2026.03.0', [
      { id: '2026.02.0', stack: { ...STACK, stripe: '22.0.2' }, notes: patchNote('note-1', 'one.diff', 'hello world\n') },
      { id: '2026.03.0', stack: { ...STACK, stripe: '22.6.2' }, notes: badNote('note-2', 'two.diff') },
    ]);

    const result = applyRun(repo, { manifestFile: manifestFile(), verification: verify() });

    // stopped at note-2, so aligned with 2026.02.0, but stripe is not moved down on the way
    expect(result.blocked).toMatchObject({ id: 'note-2', keptEarlier: true });
    expect(result.stack?.release).toBe('2026.02.0');
    expect(result.stack?.held).toEqual([
      'stripe kept at 22.1.1, not moved down to 22.0.2 (release 2026.02.0): release 2026.03.0 raises it to 22.6.2',
    ]);
    expect(readPkg('package.json').dependencies).toEqual({ react: '19.3.0', stripe: '22.1.1' });
    expect(readPkg('libs/shared/billing/package.json').dependencies.stripe).toBe('22.1.1');
    // the stack file agrees with the manifests, so check-stack passes
    expect(parse(readFileSync(join(repo, '.nestled', 'stack.yaml'), 'utf8')).packages).toEqual({ ...STACK, stripe: '22.1.1' });
  });

  it('aligns with the newest release when the run gets through every release', () => {
    writePkg('package.json', { name: 'project-a', dependencies: { stripe: '22.1.1' } });
    commitAll('stripe');
    writeFeed('2026.03.0', [
      { id: '2026.02.0', stack: { stripe: '22.0.2' }, notes: patchNote('note-1', 'one.diff', 'hello world\n') },
      { id: '2026.03.0', stack: { stripe: '22.6.2' }, notes: [] },
    ]);

    const result = applyRun(repo, { manifestFile: manifestFile(), verification: verify() });

    expect(result.status).toBe('applied');
    expect(result.stack).toMatchObject({ release: '2026.03.0', changed: ['stripe@22.1.1→22.6.2'] });
    expect(git(repo, ['log', '--format=%s']).includes('Sync Nestled stack to release 2026.02.0')).toBe(false);
  });

  it('aligns nested workspace manifests, as check-stack checks them', () => {
    writePkg('libs/shared/apollo/package.json', { name: 'apollo', dependencies: { react: '^19.0.0' } });
    commitAll('nested');
    writeFeed('2026.02.0', [{ id: '2026.02.0', stack: STACK }]);

    applyRun(repo, { manifestFile: manifestFile(), verification: verify() });

    expect(readPkg('libs/shared/apollo/package.json').dependencies.react).toBe('19.3.0');
  });
});

describe('apply: the stack record', () => {
  it('names the release the project is aligned with even when the final run changes nothing', () => {
    writePkg('package.json', { name: 'project-a', dependencies: { react: '19.3.0' } });
    writePkg('apps/web/package.json', { name: 'web', dependencies: { 'react-dom': '19.3.0' } });
    commitAll('aligned');
    const log = readUpgradeLog(repo);
    log.stack = { release: '2026.01.0', syncedAt: '2026-01-01T00:00:00.000Z', changed: ['react@19.2.0→19.3.0'] };
    writeUpgradeLog(repo, log);
    commitAll('stale record');
    writeFeed('2026.02.0', [{ id: '2026.02.0', stack: STACK, notes: patchNote('note-1', 'one.diff', 'hello world\n') }]);

    const result = applyRun(repo, { manifestFile: manifestFile(), verification: verify() });

    expect(result.status).toBe('applied');
    expect(result.stack).toMatchObject({ release: '2026.02.0', changed: [] });
    expect(readUpgradeLog(repo).stack).toMatchObject({ release: '2026.02.0', changed: [] });
  });

  it('is brought up to date by an up-to-date run too', () => {
    writePkg('package.json', { name: 'project-a', dependencies: { react: '19.3.0' } });
    writePkg('apps/web/package.json', { name: 'web', dependencies: { 'react-dom': '19.3.0' } });
    initBaseline(repo, { at: '2026.02.0' });
    const log = readUpgradeLog(repo);
    log.stack = { release: '2026.01.0', syncedAt: '2026-01-01T00:00:00.000Z', changed: ['react@19.3.0→19.2.0'] };
    writeUpgradeLog(repo, log);
    commitAll('stale record');
    writeFeed('2026.02.0', [{ id: '2026.02.0', stack: STACK }]);

    const result = applyRun(repo, { manifestFile: manifestFile(), verification: verify() });

    expect(result.status).toBe('up-to-date');
    expect(readUpgradeLog(repo).stack).toMatchObject({ release: '2026.02.0', changed: [] });
  });
});

describe('apply: commit trailers', () => {
  it('appends the trailers .nestled/config.yaml asks for to every commit it makes', () => {
    writeFileSync(join(repo, '.nestled', 'config.yaml'), 'commitTrailers:\n  - "Refs: UPGRADE-1"\n');
    commitAll('config');
    writeFeed('2026.02.0', [{ id: '2026.02.0', stack: STACK, notes: patchNote('note-1', 'one.diff', 'hello world\n') }]);

    const result = applyRun(repo, { manifestFile: manifestFile(), verification: verify() });

    expect(result.status).toBe('applied');
    const bodies = git(repo, ['log', '-2', '--format=%B%x00']).split('\0').map((b) => b.trim()).filter(Boolean);
    expect(bodies).toEqual([
      'Sync Nestled stack to release 2026.02.0\n\nRefs: UPGRADE-1',
      'Apply Nestled upgrade note-1\n\nRefs: UPGRADE-1',
    ]);
  });
});
