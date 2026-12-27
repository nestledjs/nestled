import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { applyRun } from './apply';
import { initBaseline, readUpgradeLog, writeUpgradeLog } from './baseline';
import { run } from './cli';

function git(cwd: string, args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if ((result.status ?? 1) !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout ?? '';
}

let repo: string;
let feedDir: string;
let binDir: string;
let savedPath: string | undefined;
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
  delete process.env.FAIL_INSTALL;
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
    expect(result.stack).toEqual({ release: '2026.02.0', changed: [] });
    expect(count(installLog)).toBe(0);
    expect(count(verifyLog)).toBe(0);
    expect(git(repo, ['rev-parse', 'HEAD'])).toBe(head);
    expect(readFileSync(join(repo, '.nestled', 'upgrade-log.yaml'), 'utf8')).toBe(ledger);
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
