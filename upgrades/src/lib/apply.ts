import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import {
  commitPaths,
  dirtyPaths,
  ignoredPaths,
  listFiles,
  patchPaths,
  restoreChangedFiles,
  RunChanges,
  snapshotFiles,
} from './changes';
import { compareReleaseId, Manifest, PackageRelease, UpgradeNote } from './manifest';
import {
  advanceBaseline,
  DEFAULT_CHANNEL,
  logPathFor,
  Outcome,
  readSiteConfig,
  readUpgradeLog,
  recordOutcomeIfUnset,
  SiteConfig,
  StackRecord,
  UpgradeLog,
  writeUpgradeLog,
} from './baseline';
import {
  findRelease,
  formatOverrideSkips,
  formatStackChanges,
  formatStackHolds,
  planStackSync,
  Stack,
  STACK_FILE,
  StackPlan,
  writeStackFile,
} from './stack';
import { computePending, PendingResult } from './pending';
import { resolveFeed, ResolveFeedOptions } from './feed';
import {
  checkoutBranch,
  currentBranch,
  git,
  gitOutput,
  hasUncommittedChanges,
  isGitRepo,
  longLivedBranches,
  NO_HOOKS,
  operationsInProgress,
  PrResult,
  pushAndCreatePR,
  quitOperations,
} from './git';

/** A patch must never touch our own bookkeeping. */
const PATCH_EXCLUDES = ['.nestled/**'];

export type RunStatus = 'up-to-date' | 'applied' | 'needs-review' | 'blocked' | 'verification-failed';

export interface AppliedNote {
  id: string;
  title: string;
  delivery: string;
  via3way?: boolean;
  alreadyApplied?: boolean;
  packageUpdated?: { manifest: string; name: string; version: string }[];
  /** Carried over from the note when present; a human/agent still owes this work. */
  review?: string;
}

export interface BlockedInfo {
  id: string;
  reason: string;
  output?: string;
  /**
   * Set when the note was held back only because it would touch these paths, which had uncommitted
   * changes when the run started. Nothing is wrong with the upgrade itself, so it is not recorded as
   * `blocked` in the ledger: commit or stash the paths and run again.
   */
  uncommitted?: string[];
  /**
   * Set when the rollback was skipped because HEAD held history the run did not make (a step switched
   * branches, or someone else committed): the run's changes are left in place for the operator.
   */
  notRolledBack?: string;
  /**
   * Set when the note itself could not go in mechanically (its patch did not apply, a package bump
   * failed, its area is forked, ...). The note is left pending in the ledger, never written as
   * `blocked`: adapt it by intent, then record the outcome by hand.
   */
  needsAdaptation?: boolean;
  /**
   * With `needsAdaptation`: the notes before this one, and the stack sync, were kept (committed,
   * verified and recorded) rather than rolled back; they are the run's `applied`. Nothing of this
   * note is left in the working tree.
   */
  keptEarlier?: boolean;
}

export interface VerificationResult {
  command: string;
  status: number;
  output: string;
  error: string;
  /** Set when the command was not run, with why (an optional tool that is not installed). */
  skipped?: string;
}

/** What the run's stack sync did. */
export interface StackSyncInfo {
  /** The release whose stack the project was aligned with. */
  release: string;
  /** `name@old→new` for each change made; empty when the project was already aligned. */
  changed: string[];
  /** Set when changes were needed but the sync did not run, with why. */
  skipped?: string;
  /** With `skipped`: the changes the sync would have made. */
  wouldChange?: string[];
  /** Overrides of stack packages the sync left alone, with why (`file field key (value): reason`). */
  overridesSkipped?: string[];
  /**
   * Packages kept at the project's version instead of moved down to `release`'s, because a later
   * release on the channel raises them (`name kept at x, not moved down to y ...`).
   */
  held?: string[];
  /** Set when `.nestled/stack.yaml` was written (or already matched) for `release`. */
  stackFile?: string;
}

export interface ApplyRunResult {
  status: RunStatus;
  channel: string;
  /** The branch the run worked on: the checked-out branch, unless `branch` asked for another. */
  branch?: string;
  applied: AppliedNote[];
  blocked?: BlockedInfo;
  verification?: VerificationResult[];
  baselineRelease?: string;
  pr?: PrResult;
  /** Present when the release the project ends on carries a stack. */
  stack?: StackSyncInfo;
}

export interface ApplyOptions extends ResolveFeedOptions {
  /**
   * Work on a dedicated branch instead of the checked-out one: `true` for
   * `nestled-update/<channel>-<ceiling>`, or a branch name. Created if missing, then checked out.
   * Without it, `apply` never changes the checked-out branch.
   */
  branch?: boolean | string;
  allowDirty?: boolean;
  autoPR?: boolean;
  verification?: string[];
  forkedAreas?: string[];
  defaultBranch?: string;
}

function includesPackage(note: UpgradeNote): boolean {
  return note.delivery === 'package-release' || note.delivery === 'hybrid';
}

function includesPatch(note: UpgradeNote): boolean {
  return !note.delivery || note.delivery === 'code-patch' || note.delivery === 'hybrid';
}

interface PatchAttempt {
  applied: boolean;
  alreadyApplied?: boolean;
  via3way?: boolean;
  output?: string;
}

/**
 * `undoPartial` puts back the patch's own paths after a failed 3-way attempt (which can leave conflict
 * markers and index entries behind); it must touch nothing else.
 */
function tryApplyPatch(cwd: string, diffText: string, undoPartial: () => void): PatchAttempt {
  const excludeArgs = PATCH_EXCLUDES.map((pattern) => `--exclude=${pattern}`);
  const dir = mkdtempSync(join(tmpdir(), 'nestled-upd-'));
  const file = join(dir, 'change.diff');
  writeFileSync(file, diffText, 'utf8');
  try {
    const check = git(cwd, ['apply', ...excludeArgs, '--check', file]);
    if (check.status !== 0) {
      const reverse = git(cwd, ['apply', ...excludeArgs, '--reverse', '--check', file]);
      if (reverse.status === 0) return { applied: false, alreadyApplied: true };
      const threeWay = git(cwd, ['apply', '--3way', ...excludeArgs, file]);
      if (threeWay.status === 0) return { applied: true, via3way: true };
      // 3-way may have left partial state, but only on this note's own paths.
      undoPartial();
      return { applied: false, output: check.stderr || check.stdout };
    }
    const apply = git(cwd, ['apply', ...excludeArgs, file]);
    return { applied: apply.status === 0, output: apply.stderr || apply.stdout };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

interface PackageApplyResult {
  status: 'applied' | 'blocked' | 'not-applicable';
  reason?: string;
  updated?: { manifest: string; name: string; version: string }[];
}

function safeReadPackageJson(filePath: string): Record<string, any> | null {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function walkPackageJson(dir: string, result: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const absolute = join(dir, entry.name);
    if (entry.isDirectory()) walkPackageJson(absolute, result);
    else if (entry.name === 'package.json') result.push(absolute);
  }
}

function findPackageManifests(cwd: string, releases: PackageRelease[]): string[] {
  const explicit = releases.flatMap((release) => release.manifests ?? []);
  if (explicit.length) {
    return explicit.map((manifest) => join(cwd, manifest)).filter((manifest) => existsSync(manifest));
  }
  const result: string[] = [];
  walkPackageJson(cwd, result);
  return result;
}

function verifyPublishedPackage(name: string, version: string | undefined): boolean {
  if (!name || !version) return false;
  const result = spawnSync('npm', ['view', `${name}@${version}`, 'version', '--json'], { encoding: 'utf8' });
  return (result.status ?? 1) === 0 && (result.stdout ?? '').trim() !== '';
}

/**
 * The install that rewrites the lockfile after `apply` changed manifests. Always explicitly
 * non-frozen: under `CI=true` pnpm defaults to `--frozen-lockfile` (and Yarn Berry to immutable
 * installs), which refuses exactly the lockfile update this install exists to make.
 */
export function packageManagerInstall(cwd: string): { command: string[]; env?: Record<string, string> } | null {
  if (existsSync(join(cwd, 'pnpm-lock.yaml'))) return { command: ['pnpm', 'install', '--no-frozen-lockfile'] };
  if (existsSync(join(cwd, 'yarn.lock'))) {
    // Yarn 1 never freezes by default; Berry reads this setting. A flag would break one or the other.
    return { command: ['yarn', 'install'], env: { YARN_ENABLE_IMMUTABLE_INSTALLS: 'false' } };
  }
  if (existsSync(join(cwd, 'package-lock.json'))) return { command: ['npm', 'install'] };
  return null;
}

function updateLockfile(cwd: string): { status: number; reason: string } {
  const install = packageManagerInstall(cwd);
  if (!install) return { status: 0, reason: 'No package manager lockfile detected.' };
  const { command } = install;
  const env = install.env ? { ...process.env, ...install.env } : process.env;
  const result = spawnSync(command[0], command.slice(1), { cwd, encoding: 'utf8', env });
  return {
    status: result.status ?? 1,
    reason: (result.status ?? 1) === 0 ? 'Lockfile updated.' : result.stderr || result.stdout || 'Install failed.',
  };
}

/** Whether a directory between `cwd` and `path` is a symlink (`path` itself is not checked). */
function throughLink(cwd: string, path: string): boolean {
  const expected = resolve(realpathSync(cwd), relative(cwd, dirname(path)));
  return realpathSync(dirname(path)) !== expected;
}

function lockfilePath(cwd: string): string | null {
  for (const name of ['pnpm-lock.yaml', 'yarn.lock', 'package-lock.json']) {
    if (existsSync(join(cwd, name))) return join(cwd, name);
  }
  return null;
}

interface PackagePlan {
  /** Absolute paths of the manifests the bump rewrites, with their new contents. */
  writes: { path: string; contents: string }[];
  updated: { manifest: string; name: string; version: string }[];
  /** The lockfile the install step rewrites (absolute), when there are manifests to change. */
  lockfile: string | null;
}

/** Work out what a package bump would write, without writing anything. */
function planPackageReleases(cwd: string, note: UpgradeNote): PackagePlan {
  const releases = note.packageReleases ?? [];
  const manifests = findPackageManifests(cwd, releases);
  const writes: PackagePlan['writes'] = [];
  const updated: PackagePlan['updated'] = [];
  for (const manifestPath of manifests) {
    // Writing through a symlink, of the file or of a directory above it, would change a file
    // somewhere else, which no rollback could find.
    if (lstatSync(manifestPath).isSymbolicLink() || throughLink(cwd, manifestPath)) continue;
    const pkg = safeReadPackageJson(manifestPath);
    if (!pkg) continue;
    let changed = false;
    for (const release of releases) {
      const version = release.versionRange ?? release.targetVersion ?? '';
      for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
        if (pkg[field]?.[release.name]) {
          pkg[field][release.name] = version;
          updated.push({ manifest: relative(cwd, manifestPath), name: release.name, version });
          changed = true;
        }
      }
    }
    if (changed) writes.push({ path: manifestPath, contents: `${JSON.stringify(pkg, null, 2)}\n` });
  }
  return { writes, updated, lockfile: writes.length ? lockfilePath(cwd) : null };
}

/** Absolute paths the package step of `note` would write: changed manifests and the lockfile. */
function packageTargets(plan: PackagePlan): string[] {
  return [...plan.writes.map((write) => write.path), ...(plan.lockfile ? [plan.lockfile] : [])];
}

function applyPackageReleases(cwd: string, note: UpgradeNote, plan: PackagePlan): PackageApplyResult {
  const releases = note.packageReleases ?? [];
  if (releases.some((release) => !release.targetVersion && !release.versionRange)) {
    return { status: 'blocked', reason: 'Package release is missing targetVersion and versionRange (pending release).' };
  }
  for (const release of releases) {
    const version = release.targetVersion ?? release.versionRange;
    if (!verifyPublishedPackage(release.name, version)) {
      return { status: 'blocked', reason: `Cannot verify published version for ${release.name}@${version}.` };
    }
  }
  const { updated } = plan;
  for (const write of plan.writes) writeFileSync(write.path, write.contents);
  if (updated.length === 0) {
    const names = releases.map((r) => r.name).join(', ') || 'the referenced packages';
    return { status: 'not-applicable', reason: `Project does not consume ${names}.` };
  }
  const lockfile = updateLockfile(cwd);
  return { status: lockfile.status === 0 ? 'applied' : 'blocked', reason: lockfile.reason, updated };
}

function detectPackageManager(cwd: string): string {
  if (existsSync(join(cwd, 'yarn.lock'))) return 'yarn';
  if (existsSync(join(cwd, 'package-lock.json'))) return 'npm';
  return 'pnpm';
}

function inferVerification(cwd: string): string[] {
  const pkg = safeReadPackageJson(join(cwd, 'package.json'));
  if (!pkg) return [];
  const pm = detectPackageManager(cwd);
  const scripts = pkg.scripts ?? {};
  const commands: string[] = [];
  if (scripts.lint) commands.push(`${pm} lint`);
  if (scripts.test) commands.push(`${pm} test`);
  return commands;
}

/**
 * Linters a note's verification may name that a project need not have installed. A command that
 * starts with one that is not on PATH is skipped with a warning instead of failing the run: the
 * upgrade itself is not at fault, and the project's CI still runs the check.
 */
const OPTIONAL_VERIFICATION_TOOLS = new Set(['actionlint']);

/** Why `command` should be skipped, or null to run it. */
export function optionalToolMissing(cwd: string, command: string): string | null {
  const tool = command.trim().split(/\s+/)[0];
  if (!OPTIONAL_VERIFICATION_TOOLS.has(tool)) return null;
  const found = spawnSync(`command -v ${tool}`, { cwd, shell: true, encoding: 'utf8' });
  if ((found.status ?? 1) === 0 && (found.stdout ?? '').trim() !== '') return null;
  return `${tool} is not installed (not on PATH); skipped. Install it to run this check locally; CI still runs it.`;
}

/** Run each command in turn, stopping as soon as `stop` says so (checked after every command). */
function runVerification(cwd: string, commands: string[], stop: () => boolean = () => false): VerificationResult[] {
  const results: VerificationResult[] = [];
  for (const command of commands) {
    const skipped = optionalToolMissing(cwd, command);
    if (skipped) {
      results.push({ command, status: 0, output: '', error: '', skipped });
      continue;
    }
    const result = spawnSync(command, { cwd, shell: true, encoding: 'utf8' });
    results.push({ command, status: result.status ?? 1, output: result.stdout ?? '', error: result.stderr ?? '' });
    if (stop()) break;
  }
  return results;
}

function releasesForBaseline(manifest: Manifest, pending: PendingResult) {
  return manifest.releases
    .filter((release) => {
      const aboveBaseline = !pending.baseline || compareReleaseId(release.id, pending.baseline) > 0;
      const withinCeiling = !pending.ceiling || compareReleaseId(release.id, pending.ceiling) <= 0;
      return aboveBaseline && withinCeiling;
    })
    .sort((a, b) => compareReleaseId(a.id, b.id))
    .map((release) => ({
      id: release.id,
      templateCommit: release.templateCommit,
      noteIds: (release.notes ?? []).map((note) => note.id),
    }));
}

/**
 * Why a run with no pending notes should not go on to sync the stack, or null when it can. These are
 * the states `apply` refuses for notes; with nothing but the stack to do, they are reported instead of
 * thrown, so a project that is up to date never fails `apply` on them.
 */
function stackSkipReason(projectDir: string, options: ApplyOptions): string | null {
  if (!isGitRepo(projectDir)) return 'the project is not a git repository';
  if (!options.allowDirty && hasUncommittedChanges(projectDir)) {
    return 'the project has uncommitted changes; commit them, or re-run with --allow-dirty';
  }
  const branch = currentBranch(projectDir);
  if ((!branch || branch === 'HEAD') && !options.branch) {
    return 'HEAD is detached; check out a branch, or pass --branch';
  }
  const inProgress = operationsInProgress(projectDir);
  if (inProgress.length) return `a git operation is in progress (${inProgress.join(', ')})`;
  return null;
}

/** The trailer lines `.nestled/config.yaml` asks every tool-made commit to carry. */
export function commitTrailersFrom(config: SiteConfig): string[] {
  const raw = config.commitTrailers;
  let list: unknown[] = [];
  if (typeof raw === 'string') list = [raw];
  else if (Array.isArray(raw)) list = raw;
  return list.filter((line): line is string => typeof line === 'string').map((line) => line.trim()).filter(Boolean);
}

function prBody(applied: AppliedNote[], channel: string, ceiling?: string, stack?: StackSyncInfo): string {
  const clean = applied.filter((note) => !note.review);
  const needsReview = applied.filter((note) => note.review);
  const lines = clean.map((note) => `- ${note.id} — ${note.title}`);
  const reviewSection = needsReview.length
    ? [
        '',
        '## ⚠️ Needs review before merging',
        '',
        ...needsReview.flatMap((note) => [`- **${note.id}** — ${note.title}`, '', `  ${note.review}`, '']),
      ]
    : [];
  const stackSection = stack?.changed.length
    ? ['', `## Stack aligned with release ${stack.release}`, '', ...stack.changed.map((change) => `- ${change}`)]
    : [];
  return [
    '## Nestled upgrades',
    '',
    `Channel: ${channel}${ceiling ? ` (up to ${ceiling})` : ''}`,
    '',
    ...lines,
    ...reviewSection,
    ...stackSection,
    '',
    '🤖 Applied by nestled-update',
  ].join('\n');
}

/**
 * Apply every pending upgrade for this clone's channel: notes are applied and
 * committed one at a time onto the checked-out branch (or, only when
 * `options.branch` asks for it, a dedicated one). The run stops at the first note
 * that cannot be applied cleanly and reports it as needing adaptation; the notes
 * before it, and the stack sync, are kept and verified when that note's own
 * changes can be taken out completely, and otherwise the run's commits are rolled
 * back. A failing verification run always rolls the whole run back. A stopped note
 * stays pending in the ledger: `apply` records outcomes only for notes the ledger
 * has none for, and never writes `blocked`. On every path the baseline is advanced
 * across each release whose notes are all terminal, except where the run is rolled back: a rollback
 * puts `.nestled/upgrade-log.yaml` and `.nestled/stack.yaml` back exactly as they were.
 */
export function applyRun(projectDir: string, options: ApplyOptions = {}): ApplyRunResult {
  const config: SiteConfig = readSiteConfig(projectDir);
  const log: UpgradeLog = readUpgradeLog(projectDir);
  log.upgrades ??= {};
  const channel = log.template.channel || DEFAULT_CHANNEL;

  const feed = resolveFeed(projectDir, log, options);
  const pending = computePending(feed.manifest, log);
  /**
   * Carry the baseline past every release whose notes are all terminal in the ledger, recorded by
   * hand (adapted, skipped, ...) or by this run, stopping at the first with unfinished work. Done
   * on every path, a held or failed run included: the releases before the stuck one are finished.
   * Only within a published channel: with no ceiling, nothing may advance (fail safe).
   */
  const advance = () => {
    if (pending.ceiling) advanceBaseline(log, releasesForBaseline(feed.manifest, pending));
  };
  /**
   * The newest release after `releaseId`, up to the channel's ceiling, that carries a stack: where the
   * project is headed. When this run stops short of it (a note needing adaptation or review), a
   * package that release raises is not moved down on the way.
   */
  const aheadOf = (releaseId: string): { release: string; stack: Stack } | undefined => {
    if (!pending.ceiling) return undefined;
    const later = feed.manifest.releases
      .filter((r) => r.stack && compareReleaseId(r.id, releaseId) > 0 && compareReleaseId(r.id, pending.ceiling ?? '') <= 0)
      .sort((a, b) => compareReleaseId(b.id, a.id))[0];
    return later?.stack ? { release: later.id, stack: later.stack } : undefined;
  };
  /** The stack sync for the release the project ends on, when that release carries a stack. */
  const planStackFor = (releaseId: string | undefined): { release: string; plan: StackPlan } | null => {
    const release = findRelease(feed.manifest, releaseId);
    if (!release?.stack) return null;
    const plan = planStackSync(projectDir, release.stack, log.stackExceptions, { ahead: aheadOf(release.id) });
    return { release: release.id, plan };
  };
  /** What to report about a stack sync: its overrides left alone and packages held, alongside `info`. */
  const stackInfo = (plan: StackPlan, info: StackSyncInfo): StackSyncInfo => {
    const overridesSkipped = formatOverrideSkips(plan.overridesSkipped);
    const held = formatStackHolds(plan.held, info.release);
    return {
      ...info,
      ...(overridesSkipped.length ? { overridesSkipped } : {}),
      ...(held.length ? { held } : {}),
    };
  };
  /**
   * Write `.nestled/stack.yaml` for the stack the project is aligned with, so the template's
   * `check-stack` has the stack to hold the project to. Bookkeeping, like the ledger: left uncommitted.
   */
  const recordStackFile = (target: { release: string; plan: StackPlan }, info: StackSyncInfo): StackSyncInfo => {
    writeStackFile(projectDir, target.release, target.plan.stack, target.plan.held);
    return { ...info, stackFile: STACK_FILE };
  };
  /**
   * The `stack:` record for a project now aligned with `release`: a sync that changed something is
   * always recorded; one that changed nothing is recorded only when the ledger names another release,
   * so the record never goes stale while an unchanged one keeps the changes that release made.
   */
  const stackRecordFor = (current: StackRecord | undefined, release: string, changed: string[]): StackRecord | undefined => {
    if (!changed.length && current?.release && compareReleaseId(current.release, release) === 0) return undefined;
    return { release, syncedAt: new Date().toISOString(), changed };
  };
  /** Set when the stack needs changes: the run goes on, with nothing else to do, to make them. */
  let stackOnly: { release: string; plan: StackPlan } | null = null;
  if (pending.notes.length === 0) {
    const before = structuredClone(log.template);
    advance();
    const upToDate = (stack?: StackSyncInfo): ApplyRunResult => {
      if (JSON.stringify(log.template) !== JSON.stringify(before)) writeUpgradeLog(projectDir, log);
      return {
        status: 'up-to-date',
        channel,
        applied: [],
        baselineRelease: log.template.baselineRelease,
        ...(stack ? { stack } : {}),
      };
    };
    const candidate = planStackFor(log.template.baselineRelease);
    if (!candidate) return upToDate();
    if (!candidate.plan.writes.length) {
      const record = stackRecordFor(log.stack, candidate.release, []);
      if (record) {
        log.stack = record;
        writeUpgradeLog(projectDir, log);
      }
      return upToDate(recordStackFile(candidate, stackInfo(candidate.plan, { release: candidate.release, changed: [] })));
    }
    const skipped = stackSkipReason(projectDir, options);
    if (skipped) {
      return upToDate(
        stackInfo(candidate.plan, {
          release: candidate.release,
          changed: [],
          skipped,
          wouldChange: formatStackChanges(candidate.plan.changes),
        }),
      );
    }
    // The sync runs below, guarded like any run. Nothing is written yet: the baseline moves (with the
    // stack record) only once it has succeeded, so a rollback leaves the ledger exactly as it was.
    log.template = before;
    stackOnly = candidate;
  }

  // A note the operator recorded as blocked waits for a person: re-attempting it unattended would
  // redo exactly what was refused. Stop before touching git or the working tree (the feed itself has
  // already been read, which may have fetched); the ledger entry is resolved by hand-editing it to a
  // terminal outcome, as with `needs-review`. Earlier releases that are complete still advance.
  const held = pending.notes.find((note) => note.status === 'blocked');
  if (held && held === pending.notes[0]) {
    const previousBaseline = log.template.baselineRelease;
    advance();
    if (log.template.baselineRelease !== previousBaseline) writeUpgradeLog(projectDir, log);
    return {
      status: 'blocked',
      channel,
      applied: [],
      blocked: { id: held.id, reason: 'Recorded as blocked; resolve it by hand, then record a terminal outcome.' },
      baselineRelease: log.template.baselineRelease,
    };
  }

  if (!isGitRepo(projectDir)) {
    throw new Error('Project is not a git repository; cannot apply upgrades.');
  }
  const startedClean = !hasUncommittedChanges(projectDir);
  if (!startedClean && !options.allowDirty) {
    throw new Error('Project has uncommitted changes. Commit them, or re-run with --allow-dirty.');
  }

  // Everything below works in repository-root-relative paths, the form `git status` reports. Patch
  // paths already are (git apply resolves them from the root, skipping any outside this directory).
  const root = gitOutput(projectDir, ['rev-parse', '--show-toplevel']) || projectDir;
  const prefix = gitOutput(projectDir, ['rev-parse', '--show-prefix']);
  const fromAbsolute = (path: string) => {
    const fromHere = relative(projectDir, path);
    return posix.normalize(`${prefix}${sep === '/' ? fromHere : fromHere.split(sep).join('/')}`);
  };
  // What the user had uncommitted when we started is theirs: no note may write it, no rollback may revert it.
  const dirtyAtStart = startedClean ? new Set<string>() : dirtyPaths(root);
  // Git reports a dirty submodule (or other nested repository) as one directory, whose contents no
  // snapshot here can protect from what a step might run inside it. Refuse before touching anything.
  const isDir = (path: string) => lstatSync(join(root, path), { throwIfNoEntry: false })?.isDirectory();
  const nested = [...dirtyAtStart].filter(isDir);
  if (nested.length) {
    const what = nested.length === 1 ? 'is a submodule or nested repository' : 'are submodules or nested repositories';
    throw new Error(`${nested.join(', ')} ${what} with uncommitted changes; commit or stash them first.`);
  }

  // A merge, cherry-pick, revert or rebase in progress is not a state to build upgrade commits on, and
  // rolling back would have to guess which part of it was ours.
  const inProgress = operationsInProgress(projectDir);
  if (inProgress.length) {
    throw new Error(`A git operation is in progress (${inProgress.join(', ')}); finish or abort it first.`);
  }

  // A PR needs a named branch other than its base. Check before anything is applied or recorded: once
  // outcomes and the baseline are written, a re-run with --branch finds nothing left to do.
  const wantsPR = options.autoPR ?? config.autoPR;
  const prBase = options.defaultBranch ?? config.defaultBranch ?? 'develop';
  const startBranch = currentBranch(projectDir);
  const detached = !startBranch || startBranch === 'HEAD';
  // Work on the checked-out branch: the operator is usually on their own PR branch, and moving them
  // off it is not this command's call. Only an explicit `branch` option switches.
  let branch: string | undefined = detached ? undefined : startBranch;
  if (options.branch) {
    branch =
      typeof options.branch === 'string'
        ? options.branch
        : `nestled-update/${channel}-${pending.ceiling ?? log.template.baselineRelease}`;
  }
  if (wantsPR) {
    if (!branch) throw new Error('HEAD is detached; pass --branch to open a PR from an upgrade branch.');
    // An unattended PR pushes the branch it ran on: never a shared, long-lived one.
    if (longLivedBranches(projectDir, [prBase]).has(branch)) {
      const how = options.branch ? 'pass --branch, or --branch <name> with a working branch' : 'pass --branch';
      throw new Error(`${branch} is a long-lived branch; to open a PR, ${how} to apply on an upgrade branch.`);
    }
  } else if (!branch) {
    // Commits on a detached HEAD belong to no branch and are easily lost.
    throw new Error(
      'HEAD is detached; check out the branch to apply on, or pass --branch to apply on an upgrade branch.',
    );
  }

  if (options.branch && branch) {
    const startRef = detached ? gitOutput(projectDir, ['rev-parse', 'HEAD']) : startBranch;
    const ledgerFile = logPathFor(projectDir);
    const readLedger = () => (existsSync(ledgerFile) ? readFileSync(ledgerFile, 'utf8') : null);
    const ledgerBefore = readLedger();
    // Switch branches without running hooks: on a dirty tree one could rewrite the user's work, and on
    // any tree it could create files before the run starts tracking what it changes.
    // Nor overwriting ignored files: an untracked, ignored ledger here is the operator's only copy.
    checkoutBranch(projectDir, branch, { hooks: false, overwriteIgnore: false });
    // An existing branch can carry a different ledger. The pending work, and any outcome the run
    // records, were read from the one we started with, so applying here could ignore or overwrite
    // that branch's outcomes. Go back, untouched, and let the operator choose. From the repository
    // root: the destination may not have the project's directory at all.
    if (readLedger() !== ledgerBefore) {
      const back = git(root, [...NO_HOOKS, 'checkout', '--no-overwrite-ignore', startRef]);
      if (back.status !== 0) {
        throw new Error(
          `${branch} has a different .nestled/upgrade-log.yaml, and switching back to ${startRef} failed: ` +
            `${back.stderr || back.stdout}. You are on ${branch}; nothing was applied.`,
        );
      }
      throw new Error(
        `${branch} has a different .nestled/upgrade-log.yaml from ${startRef}; check it out and run apply there, ` +
          'or pass --branch with a new branch name.',
      );
    }
  }
  const startCommit = gitOutput(projectDir, ['rev-parse', 'HEAD']);
  /** The symbolic HEAD the run works on; a step that moves it elsewhere is not the run's to undo. */
  const headRef = () => gitOutput(root, ['symbolic-ref', '--quiet', 'HEAD']) || 'HEAD';
  const runRef = headRef();
  /**
   * A step (an install script, a hook, verification) left HEAD on another branch. From then on nothing
   * in the working tree or ledger is the run's: no restore, no rollback, no outcome, no baseline.
   */
  const movedAway = () => headRef() !== runRef;
  /** Set when the rollback found history it can't attribute to the run, and so left everything alone. */
  let notRolledBack: string | undefined;
  /** Outcomes this run decided on, recorded only where the ledger has none when it is written. */
  const runOutcomes = new Map<string, Outcome>();
  /** The stack sync to record; set only once the run has succeeded. */
  let stackRecord: StackRecord | undefined;
  /**
   * Write the run's outcomes and baseline into the ledger as it is on disk now, not as it was read:
   * a step (a merge during verification) may have brought in outcomes and fields of its own, which
   * are kept. Only notes with no outcome there get the run's; the baseline then advances across
   * every release that the resulting ledger shows complete.
   */
  const persist = (releases: ReturnType<typeof releasesForBaseline>) => {
    // A step that deleted the ledger must not cost it its channel, feed and outcomes: fall back to the
    // ledger as the run read it.
    const current = existsSync(logPathFor(projectDir)) ? readUpgradeLog(projectDir) : log;
    current.upgrades ??= {};
    for (const [id, outcome] of runOutcomes) recordOutcomeIfUnset(current, id, outcome);
    if (stackRecord) current.stack = stackRecord;
    // Never move a baseline backwards: a merged-in ledger may already be past some of these releases.
    const above = current.template.baselineRelease;
    advanceBaseline(
      current,
      releases.filter((release) => !above || compareReleaseId(release.id, above) > 0),
    );
    writeUpgradeLog(projectDir, current);
    log.template = current.template;
    log.upgrades = current.upgrades;
    if (current.stack) log.stack = current.stack;
  };
  const movedAwayBlock = (id: string): BlockedInfo => ({
    id,
    reason: `A step switched HEAD from ${runRef} to ${headRef()}; nothing was recorded.`,
  });
  /** Every commit the run made, its own and those its steps (install scripts, hooks, verification) made. */
  const runCommits = new Set<string>();
  const forked = new Set(options.forkedAreas ?? config.forkedAreas ?? []);
  const changes = new RunChanges(root, startCommit);
  // Our own bookkeeping (the project's `.nestled/`, and the repository root's when the project is a
  // subdirectory) is never the run's to delete, whatever a step or a reset does to it: put it back
  // after any rollback (the upgrade log is then rewritten from memory as usual).
  const bookkeepingDirs = [...new Set([`${prefix}.nestled/`, '.nestled/'])];
  const isBookkeeping = (path: string) => bookkeepingDirs.some((dir) => path.startsWith(dir));
  // What is on disk, plus what the start commit tracks there (a staged deletion must come back as one).
  const trackedBookkeeping = startCommit
    ? git(root, ['ls-tree', '-r', '-z', '--name-only', '--full-tree', startCommit, '--', ...bookkeepingDirs])
        .stdout.split('\0')
        .filter(Boolean)
    : [];
  // ...and what is only in the index (a staged addition whose file has since been deleted).
  const indexedBookkeeping = git(root, ['ls-files', '-z', '--full-name', '--', ...bookkeepingDirs])
    .stdout.split('\0')
    .filter(Boolean);
  const bookkeepingAtStart = snapshotFiles(root, [
    // Named even when absent, so a rollback removes one the run created (the stack file is written
    // before verification, for check-stack to read).
    `${prefix}.nestled/upgrade-log.yaml`,
    `${prefix}${STACK_FILE}`,
    ...bookkeepingDirs.flatMap((dir) => listFiles(root, dir) ?? []),
    ...trackedBookkeeping,
    ...indexedBookkeeping,
  ]);
  /** User state that could not be put back, and where it was saved instead; reported with any block. */
  const unrecovered: { path: string; savedTo: string }[] = [];
  const withRecovery = (blockedInfo: BlockedInfo): BlockedInfo => {
    const info = notRolledBack
      ? { ...blockedInfo, reason: `${blockedInfo.reason} ${notRolledBack}`, notRolledBack }
      : blockedInfo;
    if (!unrecovered.length) return info;
    const notes = unrecovered.map(({ path, savedTo }) => `could not restore ${path}; its saved state is in ${savedTo}`);
    return { ...info, reason: `${info.reason} Also: ${notes.join('; ')}.` };
  };
  const uncommittedBlock = (id: string, paths: string[]): BlockedInfo | null => {
    // The user's: dirty at the start, or a pre-existing ignored file an earlier step surfaced.
    const overlap = paths.filter((path) => dirtyAtStart.has(path) || changes.isPreserved(path));
    if (!overlap.length) return null;
    const subject = `${overlap.join(', ')} ${overlap.length === 1 ? 'has' : 'have'}`;
    const reason = `${subject} uncommitted changes this upgrade would overwrite; commit or stash them first, then re-run.`;
    return { id, reason, uncommitted: overlap };
  };
  /**
   * Run a step that executes third-party code (an install's lifecycle scripts, git hooks, verification):
   * whatever it newly dirties or commits is recorded as the run's own (and returned as `sideEffects`),
   * and any file the user had uncommitted changes in that it rewrote is put back (`clobbered`).
   */
  const guarded = <T>(step: () => T): { result: T; sideEffects: string[]; clobbered: string[] } => {
    const dirtyBefore = dirtyPaths(root);
    const ignoredBefore = ignoredPaths(root);
    const headBefore = gitOutput(root, ['rev-parse', 'HEAD']);
    // Not the bookkeeping: a step may bring outcomes into it (a merge), and the rollback snapshot
    // already protects it whenever a rollback is allowed.
    const userFiles = snapshotFiles(
      root,
      [...dirtyAtStart].filter((path) => !isBookkeeping(path)),
    );
    // Committer times have one-second resolution.
    const stepStart = Math.floor(Date.now() / 1000) - 1;
    const result = step();
    // Moved to another branch: its files and index are that branch's. Restore nothing, claim nothing;
    // the caller stops the run.
    if (movedAway()) return { result, sideEffects: [], clobbered: [] };
    // What it left uncommitted, and what it committed (a script, or a hook, can commit too).
    const changed = new Set([...dirtyPaths(root)].filter((path) => !dirtyBefore.has(path) && !isBookkeeping(path)));
    const headAfter = gitOutput(root, ['rev-parse', 'HEAD']);
    // A commit is the run's only when the step created it on the run's branch: committed after the
    // step started, and on no other ref. Commits a step merely brought in (a merge of an existing
    // branch) are someone else's history, and a rollback refuses to reset over them (below).
    if (headBefore && headAfter && headAfter !== headBefore && !movedAway()) {
      const made = git(root, ['log', '--format=%H %ct', `${headBefore}..${headAfter}`]).stdout;
      for (const line of made.split('\n').filter(Boolean)) {
        const [sha, time] = line.split(' ');
        if (Number(time) < stepStart) continue;
        const holders = gitOutput(root, ['for-each-ref', '--format=%(refname)', '--contains', sha])
          .split('\n')
          .filter((ref) => ref && ref !== runRef);
        if (!holders.length) runCommits.add(sha);
      }
    }
    if (headBefore && headAfter && headAfter !== headBefore) {
      const committed = git(root, ['diff', '--name-only', '-z', '--no-renames', headBefore, headAfter]).stdout;
      for (const path of committed.split('\0').filter(Boolean)) if (!isBookkeeping(path)) changed.add(path);
    }
    // A user path the step committed counts as clobbered even when its file and index entry still
    // match: the user's work is now inside a commit, which only a rollback takes back out.
    const userRestore = restoreChangedFiles(root, userFiles);
    unrecovered.push(...userRestore.unrecovered);
    const clobbered = new Set(userRestore.restored);
    [...changed].filter((path) => dirtyAtStart.has(path)).forEach((path) => clobbered.add(path));
    // The user's paths are protected above, never taken over as the run's own.
    const sideEffects = changes.didChange(
      [...changed].filter((path) => !dirtyAtStart.has(path)),
      ignoredBefore,
    );
    return { result, sideEffects, clobbered: [...clobbered] };
  };

  /**
   * Undo the run: drop its commits and put back exactly the paths it touched. Every other file,
   * including everything uncommitted at the start of an `--allow-dirty` run, is left as it is.
   */
  /**
   * Why the run's history can't safely be undone, or null when it can: HEAD must still be the branch
   * the run started on, descend from `startCommit`, and hold nothing since then but the run's commits.
   */
  const foreignHistory = (): string | null => {
    // The branch first: an unborn start has no commit to compare, but can still be switched away from.
    const ref = headRef();
    if (ref !== runRef) return `HEAD moved from ${runRef} to ${ref} during the run.`;
    if (!startCommit) return null;
    if (git(root, ['merge-base', '--is-ancestor', startCommit, 'HEAD']).status !== 0) {
      return `HEAD no longer descends from ${startCommit}, where the run started.`;
    }
    const since = git(root, ['rev-list', `${startCommit}..HEAD`]).stdout.split('\n').filter(Boolean);
    const foreign = since.filter((sha) => !runCommits.has(sha));
    return foreign.length ? `${foreign.join(', ')} ${foreign.length === 1 ? 'is a commit' : 'are commits'} the run did not make.` : null;
  };

  const rollback = () => {
    // Never reset over history that isn't the run's: report it and leave the tree for the operator.
    const foreign = foreignHistory();
    if (foreign) {
      notRolledBack = `Nothing was rolled back: ${foreign} Review the branch and working tree, and undo the run's commits by hand.`;
      // The bookkeeping too: on another branch it's that branch's, and on this one a step may have
      // brought in outcomes (a merge) that the pre-run snapshot would throw away.
      return;
    }
    // The run is being undone, so are the outcomes it decided on: a `not-applicable` judged against a
    // tree an earlier note changed may no longer hold once that note is rolled back.
    runOutcomes.clear();
    // None was in progress at the start, so any merge (or similar) a step left behind is the run's.
    quitOperations(root);
    if (startedClean && startCommit) {
      // The tree was clean (outside `.nestled/`) when we started, so nothing here is anyone else's work.
      const reset = git(projectDir, ['reset', '--hard', startCommit]);
      if (reset.status !== 0) throw new Error(`Rollback could not reset to ${startCommit}: ${reset.stderr}`);
      changes.restore();
    } else {
      // Keep the index and working tree: they hold the user's uncommitted changes as well as ours. Put
      // the run's own paths back first, which also clears any conflict entries a step left on them.
      changes.restore();
      if (startCommit) {
        const reset = git(root, ['reset', '--soft', startCommit]);
        if (reset.status !== 0) throw new Error(`Rollback could not move HEAD back to ${startCommit}: ${reset.stderr}`);
      }
    }
    unrecovered.push(...restoreChangedFiles(root, bookkeepingAtStart).unrecovered);
  };

  const applied: { note: UpgradeNote; entry: AppliedNote }[] = [];
  /** Each applied note's commit, and HEAD after it, in order. */
  const noteHeads: { id: string; sha: string }[] = [];
  const reflogEntries = () =>
    git(root, ['reflog', 'show', '--format=%H%x09%gs', 'HEAD']).stdout.split('\n').filter(Boolean);
  const reflogLength = () => reflogEntries().length;
  /**
   * The commit the commit step made, found by position in the reflog entries it added rather than by
   * subject (a `commit-msg` hook or an inherited `GIT_REFLOG_ACTION` can change that). Entries that
   * left HEAD where it was (a pre-commit hook's `reset --soft HEAD`) are skipped; the first that moved
   * it must be a child of `headBefore`, as `git commit` makes. Anything else is ambiguous: `''`, which
   * finalization refuses. `undefined` when HEAD never moved (nothing was committed).
   */
  const commitMadeSince = (before: number, headBefore: string): string | undefined => {
    const entries = reflogEntries();
    const added = entries
      .slice(0, Math.max(0, entries.length - before))
      .map((line) => line.split('\t')[0])
      .reverse();
    const first = added.find((sha) => sha !== headBefore);
    if (!first) return undefined;
    const parent = git(root, ['rev-parse', '--verify', '--quiet', `${first}^`]).stdout.trim();
    return parent === headBefore ? first : '';
  };
  /** Whether any of `paths` has changes for a commit to take (so the commit step must make one). */
  const hasChangesIn = (paths: string[]) => {
    for (let i = 0; i < paths.length; i += 500) {
      const chunk = paths.slice(i, i + 500);
      if (git(root, ['--literal-pathspecs', 'status', '--porcelain', '--', ...chunk]).stdout.trim()) return true;
    }
    return false;
  };
  /**
   * Commit `touched` as one step of the run, guarded like any step that runs third-party code (commit
   * hooks), and remember the commit so finalization can check it survived. Returns why the step was
   * held, or null.
   */
  const trailers = commitTrailersFrom(config);
  const commitStep = (id: string, subject: string, touched: Set<string>): BlockedInfo | null => {
    const message = trailers.length ? `${subject}\n\n${trailers.join('\n')}` : subject;
    // HEAD's reflog before the commit: a post-commit hook can move HEAD again before `commitPaths`
    // returns, so the step's own commit is found in the entries the commit step added.
    const reflogBefore = reflogLength();
    const headBeforeCommit = gitOutput(root, ['rev-parse', '--verify', '--quiet', 'HEAD']);
    const expectCommit = hasChangesIn([...touched]);
    // Only the step's own paths, even on a clean start: `add -A` would also sweep in an ignored file a
    // step merely un-ignored, which a later `reset --hard` would then delete.
    const commit = guarded(() => commitPaths(root, message, [...touched]));
    if (movedAway()) return movedAwayBlock(id);
    const clobberBlock = uncommittedBlock(id, commit.clobbered);
    if (clobberBlock) return clobberBlock;
    if (!commit.result) {
      return { id, reason: 'Committing the upgrade failed; a commit hook may have rejected it.', needsAdaptation: true };
    }
    // The step's commit (or HEAD, when it committed nothing); finalization requires both to still be
    // in HEAD's history, so a hook that dropped the commit it was run for is caught.
    const made = commitMadeSince(reflogBefore, headBeforeCommit);
    // Something was there to commit, yet no commit can be found (no reflog entry): its survival can't
    // be checked, so finalization refuses.
    if (made !== undefined || expectCommit) noteHeads.push({ id, sha: made ?? '' });
    noteHeads.push({ id, sha: gitOutput(root, ['rev-parse', 'HEAD']) });
    return null;
  };
  /** Write the stack plan, install, and commit it, as one guarded step. Returns why it was held, or null. */
  function syncStack(release: string, plan: StackPlan): BlockedInfo | null {
    const id = `stack sync (release ${release})`;
    const hint =
      'To keep a package at another version, record it under stackExceptions in .nestled/upgrade-log.yaml.';
    const lockfile = lockfilePath(projectDir);
    // An install writes through a linked lockfile to a file elsewhere, which no rollback could find.
    if (lockfile && (lstatSync(lockfile).isSymbolicLink() || throughLink(projectDir, lockfile))) {
      return { id, reason: `${fromAbsolute(lockfile)} is a symlink; align the stack and update the lockfile by hand.` };
    }
    const targets = [...plan.writes.map((write) => write.path), ...(lockfile ? [lockfile] : [])].map(fromAbsolute);
    const dirty = uncommittedBlock(id, targets);
    if (dirty) return dirty;
    changes.willTouch(targets);
    const touched = new Set(targets);
    const step = guarded(() => {
      for (const write of plan.writes) writeFileSync(write.path, write.contents);
      return updateLockfile(projectDir);
    });
    if (movedAway()) return movedAwayBlock(id);
    step.sideEffects.forEach((path) => touched.add(path));
    const clobbered = uncommittedBlock(id, step.clobbered);
    if (clobbered) return clobbered;
    if (step.result.status !== 0) {
      return { id, reason: `The install after aligning the stack failed. ${hint}`, output: step.result.reason };
    }
    const committed = commitStep(id, `Sync Nestled stack to release ${release}`, touched);
    return committed ? { ...committed, needsAdaptation: undefined } : null;
  }
  /** Paths of `paths` in `commit`'s tree. */
  const inTree = (commit: string, paths: string[]): Set<string> => {
    const found = new Set<string>();
    for (let i = 0; i < paths.length; i += 100) {
      const chunk = paths.slice(i, i + 100);
      git(root, ['--literal-pathspecs', 'ls-tree', '-r', '-z', '--name-only', '--full-tree', commit, '--', ...chunk])
        .stdout.split('\0')
        .filter(Boolean)
        .forEach((path) => found.add(path));
    }
    return found;
  };
  /**
   * Take out everything a note that could not go in left behind, so the notes before it can be kept:
   * each path it touched goes back to how `head` (the commit before it) has it, in the index and the
   * working tree. True only when that leaves no trace of the note: HEAD is still `head`, no git
   * operation is in progress, and nothing is dirty that was not dirty when the run started. A false
   * return means the caller rolls the whole run back instead.
   */
  function undoNote(touched: Set<string>, head: string): boolean {
    if (!head || movedAway() || notRolledBack) return false;
    if (gitOutput(root, ['rev-parse', 'HEAD']) !== head || operationsInProgress(projectDir).length) return false;
    const paths = [...touched].filter((path) => !isBookkeeping(path));
    if (!resetPathsTo(head, paths)) return false;
    if (gitOutput(root, ['rev-parse', 'HEAD']) !== head) return false;
    return [...dirtyPaths(root)].every((path) => dirtyAtStart.has(path) || isBookkeeping(path));
  }
  /** Put each of `paths` back to how `head` has it (index and working tree). False when a step failed. */
  function resetPathsTo(head: string, paths: string[]): boolean {
    try {
      const inHead = inTree(head, paths);
      const atStart = startCommit ? inTree(startCommit, paths) : new Set<string>();
      const fromHead = paths.filter((path) => inHead.has(path));
      for (let i = 0; i < fromHead.length; i += 100) {
        const chunk = fromHead.slice(i, i + 100);
        if (git(root, [...NO_HOOKS, '--literal-pathspecs', 'checkout', head, '--', ...chunk]).status !== 0) return false;
      }
      return clearPathsNotIn(paths.filter((path) => !inHead.has(path)), atStart);
    } catch {
      return false;
    }
  }
  /**
   * Paths the kept commit does not have: unstage them, then delete one an earlier note deleted
   * (tracked at the start, in `atStart`), and put any other back to its pre-run state (absent, or the
   * user's ignored file).
   */
  function clearPathsNotIn(rest: string[], atStart: Set<string>): boolean {
    const indexed = new Set(
      rest.length ? git(root, ['--literal-pathspecs', 'ls-files', '-z', '--', ...rest]).stdout.split('\0') : [],
    );
    const staged = rest.filter((path) => indexed.has(path));
    if (staged.length && git(root, ['--literal-pathspecs', 'rm', '--cached', '-f', '-q', '--', ...staged]).status !== 0) {
      return false;
    }
    for (const path of rest) {
      if (!atStart.has(path)) {
        changes.restore([path]);
        continue;
      }
      const stat = lstatSync(join(root, path), { throwIfNoEntry: false });
      if (stat && !stat.isDirectory()) rmSync(join(root, path), { force: true });
    }
    return true;
  }
  let blocked: BlockedInfo | null = null;
  /**
   * Set to the releaseId of the first note carrying `review`. Baseline must not advance past
   * this release — see the comment on `advanceBaseline` below — so later notes, even ones that
   * would apply cleanly, are left pending rather than climbing past unreviewed work.
   */
  let reviewReleaseId: string | null = null;
  /** The note being applied: the paths it has touched, and HEAD before it (its predecessors' commit). */
  let current: { touched: Set<string>; head: string } | null = null;

  for (const note of pending.notes) {
    const noteTouched = new Set<string>();
    current = { touched: noteTouched, head: gitOutput(root, ['rev-parse', '--verify', '--quiet', 'HEAD']) };
    if (note.status === 'blocked') {
      blocked = { id: note.id, reason: 'Recorded as blocked; resolve it by hand, then record a terminal outcome.' };
      break;
    }
    if (note.area && forked.has(note.area)) {
      blocked = {
        id: note.id,
        reason: `Area "${note.area}" is marked forked; review intent before applying.`,
        needsAdaptation: true,
      };
      break;
    }
    const entry: AppliedNote = { id: note.id, title: note.title, delivery: note.delivery };

    if (includesPackage(note)) {
      const plan = planPackageReleases(projectDir, note);
      // An install writes through a linked lockfile to a file elsewhere, which no rollback could find.
      if (plan.lockfile && (lstatSync(plan.lockfile).isSymbolicLink() || throughLink(projectDir, plan.lockfile))) {
        blocked = {
          id: note.id,
          reason: `${fromAbsolute(plan.lockfile)} is a symlink; update the lockfile by hand.`,
          needsAdaptation: true,
        };
        break;
      }
      const targets = packageTargets(plan).map(fromAbsolute);
      blocked = uncommittedBlock(note.id, targets);
      if (blocked) break;
      changes.willTouch(targets);
      targets.forEach((path) => noteTouched.add(path));
      // The install may write more than the lockfile, and its scripts may write anything.
      const { result, sideEffects, clobbered } = guarded(() => applyPackageReleases(projectDir, note, plan));
      if (movedAway()) {
        blocked = movedAwayBlock(note.id);
        break;
      }
      sideEffects.forEach((path) => noteTouched.add(path));
      blocked = uncommittedBlock(note.id, clobbered);
      if (blocked) break;
      if (result.status === 'blocked') {
        blocked = { id: note.id, reason: result.reason ?? 'Package release blocked.', needsAdaptation: true };
        break;
      }
      if (result.status === 'not-applicable' && !includesPatch(note)) {
        runOutcomes.set(note.id, 'not-applicable');
        continue;
      }
      entry.packageUpdated = result.updated;
    }

    if (includesPatch(note)) {
      if (!note.patch) {
        blocked = { id: note.id, reason: 'Note declares a code patch but has no patch reference.', needsAdaptation: true };
        break;
      }
      const diff = feed.readPatch(note.patch);
      if (diff == null) {
        blocked = { id: note.id, reason: `Patch not found in feed: ${note.patch}`, needsAdaptation: true };
        break;
      }
      const paths = patchPaths(diff, PATCH_EXCLUDES).filter((path) => path.startsWith(prefix));
      blocked = uncommittedBlock(note.id, paths);
      if (blocked) break;
      changes.willTouch(paths);
      paths.forEach((path) => noteTouched.add(path));
      // Guarded like any other step: a patch that drops an ignore rule surfaces the user's ignored files,
      // which must be known as theirs before a later step can commit them.
      const patchStep = guarded(() => tryApplyPatch(projectDir, diff, () => changes.restore(paths)));
      if (movedAway()) {
        blocked = movedAwayBlock(note.id);
        break;
      }
      blocked = uncommittedBlock(note.id, patchStep.clobbered);
      if (blocked) break;
      const patch = patchStep.result;
      if (!patch.applied && !patch.alreadyApplied) {
        blocked = {
          id: note.id,
          reason: 'Patch did not apply cleanly; intent-based adaptation required.',
          output: patch.output,
          needsAdaptation: true,
        };
        break;
      }
      entry.via3way = patch.via3way;
      entry.alreadyApplied = patch.alreadyApplied;
    }

    if (note.review) entry.review = note.review;

    // Commit hooks run third-party code too (formatters, generators), so committing is guarded.
    blocked = commitStep(note.id, `Apply Nestled upgrade ${note.id}`, noteTouched);
    if (blocked) break;
    applied.push({ note, entry });

    // A note with no mechanical component at all (pure `intent-only`) still reaches here with
    // nothing to commit beyond a no-op; committing is a no-op when nothing changed. Either way,
    // stop climbing the release ladder here: later notes may build on the judgment call this one
    // is waiting on, so they stay pending rather than applying past it.
    if (entry.review) {
      reviewReleaseId = note.releaseId;
      break;
    }
  }

  // Hold the baseline just below reviewReleaseId, not just below `pending.ceiling`: computePending
  // stops re-offering a release once the baseline passes it, terminal-note-status or not (see
  // pending.ts). Advancing past an unreviewed note would make `review` unrecoverable — the only
  // durable record left would be the ledger's bare `needs-review` string. Held back, `check` keeps
  // re-fetching and re-printing the note's `review` text on every run until someone resolves it by
  // hand-editing this entry to a terminal outcome, the same way `blocked` already works. Only within
  // a published channel: with no ceiling, nothing may advance (fail safe).
  const eligibleReleases = pending.ceiling
    ? releasesForBaseline(feed.manifest, pending).filter(
        (release) => !reviewReleaseId || compareReleaseId(release.id, reviewReleaseId) < 0,
      )
    : [];

  /**
   * A note that needs adaptation stops the run, but no longer undoes the notes before it: those
   * applied cleanly, so they are kept, then the stack sync and verification run as usual and their
   * outcomes are recorded. Only when the note's own changes can be taken out completely (see
   * `undoNote`); otherwise the whole run is rolled back, as before. Set while that applies.
   */
  let paused: BlockedInfo | null = null;
  if (blocked?.needsAdaptation && current && undoNote(current.touched, current.head)) {
    paused = blocked;
    blocked = null;
  }

  /**
   * Stack sync: align the project with the stack of the release its baseline will be at once this
   * run's outcomes are recorded (the newest release it applied, or the one it was already on). Only
   * package.json entries that already declare a stack package change; nothing is added. One commit,
   * then the same verification as the notes; a failure rolls back the whole run, like any step.
   */
  let stackSync: { release: string; plan: StackPlan } | null = null;
  /** Set when the release the run ends on carries a stack the project already matches. */
  let stackAlignedCandidate: { release: string; plan: StackPlan } | null = null;
  if (!blocked) {
    let candidate = stackOnly;
    if (!candidate) {
      const simulated: UpgradeLog = { template: { ...log.template }, upgrades: structuredClone(log.upgrades) };
      for (const [id, outcome] of runOutcomes) recordOutcomeIfUnset(simulated, id, outcome);
      for (const { note, entry } of applied) {
        const outcome: Outcome = entry.review ? 'needs-review' : entry.alreadyApplied ? 'superseded' : 'applied';
        recordOutcomeIfUnset(simulated, note.id, outcome);
      }
      const above = simulated.template.baselineRelease;
      advanceBaseline(
        simulated,
        eligibleReleases.filter((release) => !above || compareReleaseId(release.id, above) > 0),
      );
      candidate = planStackFor(simulated.template.baselineRelease);
    }
    if (candidate && !candidate.plan.writes.length) stackAlignedCandidate = candidate;
    if (candidate?.plan.writes.length) {
      stackSync = candidate;
      blocked = syncStack(candidate.release, candidate.plan);
    }
  }
  // Stopped at the first note with nothing before it to keep: report it as before. The run then made
  // nothing (the note is already taken out), so, as when a note is recorded as blocked, the baseline
  // still moves across the releases before it that the ledger already shows complete.
  const madeNothing = !!paused && !applied.length && !stackSync;
  if (madeNothing) {
    blocked = paused;
    paused = null;
  }

  if (blocked) {
    // The rollback puts the ledger and the stack file back exactly as they were: no outcome, baseline,
    // lastReviewedCommit or stack record from this run survives it. Never recorded as `blocked`: whether
    // the note can go in is the operator's call. It stays pending (or keeps whatever outcome the
    // operator already gave it) and is reported as needing adaptation.
    rollback();
    if (madeNothing && !notRolledBack && !movedAway()) persist(eligibleReleases);
    return {
      status: 'blocked',
      channel,
      branch,
      applied: [],
      blocked: withRecovery(blocked),
      baselineRelease: log.template.baselineRelease,
    };
  }

  // A note's own `verification` takes precedence over the consumer's auto-detected lint/test
  // scripts: the full suite may need infrastructure (a database, Docker) an unattended rollout
  // can't assume is running, and would catch unrelated pre-existing failures rather than this
  // specific change. An explicit --verify still wins, for an operator forcing an ad-hoc check.
  const noteVerification = [...new Set(applied.flatMap(({ note }) => note.verification ?? []))];
  const commands =
    options.verification ?? (noteVerification.length ? noteVerification : config.verification ?? inferVerification(projectDir));
  // Where the applied notes left HEAD: finalization requires verification to have kept that history.
  const appliedHead = gitOutput(root, ['rev-parse', 'HEAD']);
  // Write `.nestled/stack.yaml` for the stack the project is now aligned with before verifying: a
  // verification that runs the template's check-stack reads it, and against the previous release's
  // stack would see this run's own sync as drift. A rollback puts the previous file back.
  const stackTarget = stackSync ?? stackAlignedCandidate;
  if (stackTarget) writeStackFile(projectDir, stackTarget.release, stackTarget.plan.stack, stackTarget.plan.held);
  const guardedVerification =
    applied.length || stackSync ? guarded(() => runVerification(projectDir, commands, movedAway)) : null;
  const verification = guardedVerification?.result ?? [];
  const failed = verification.find((item) => item.status !== 0);
  if (failed) {
    // The run's notes were rolled back, the ledger and stack file with them; the notes stay pending
    // rather than being recorded as `blocked`.
    rollback();
    return {
      status: 'verification-failed',
      channel,
      branch,
      applied: [],
      verification,
      blocked: withRecovery({ id: failed.command, reason: `Verification failed: ${failed.command}` }),
      baselineRelease: log.template.baselineRelease,
    };
  }
  // Verification passed, but rewrote or committed the user's uncommitted work: undo the run rather than
  // ship it. Like any block caused by the user's work, it is not recorded against the notes.
  const verificationBlock = uncommittedBlock(commands.join('; '), guardedVerification?.clobbered ?? []);
  // Verification passed but left HEAD on another branch: the upgrade commits are on the run's branch,
  // so recording them, or advancing a baseline, on this one would be false. Leave it all alone.
  if (movedAway()) {
    rollback();
    return {
      status: 'blocked',
      channel,
      branch,
      applied: [],
      verification,
      blocked: withRecovery(movedAwayBlock(commands.join('; '))),
      baselineRelease: log.template.baselineRelease,
    };
  }
  // Every applied note's commit, and where the notes left HEAD, must still be in HEAD's history. A step
  // (a later note's install script, a hook, verification) may have reset or rebased one away, and
  // recording it as applied, or advancing the baseline past it, would then be false. Leave the tree
  // and the ledger for the operator. A descendant (a merge on top) is fine.
  const lost = [...noteHeads, ...(appliedHead ? [{ id: 'the applied upgrades', sha: appliedHead }] : [])].filter(
    ({ sha }) => !sha || git(root, ['merge-base', '--is-ancestor', sha, 'HEAD']).status !== 0,
  );
  if (lost.length) {
    const what = [
      ...new Set(lost.map(({ id, sha }) => (sha ? `${sha} (${id})` : `the commit for ${id}, which can't be identified,`))),
    ].join(', ');
    notRolledBack = `Nothing was rolled back or recorded: a step rewrote the branch, and ${what} ${lost.length === 1 ? 'is' : 'are'} no longer in HEAD's history. Review the branch by hand.`;
    return {
      status: 'blocked',
      channel,
      branch,
      applied: [],
      verification,
      blocked: withRecovery({ id: lost[0].id, reason: 'A step rewrote the branch history.' }),
      baselineRelease: log.template.baselineRelease,
    };
  }
  if (verificationBlock) {
    rollback();
    return {
      status: 'blocked',
      channel,
      branch,
      applied: [],
      verification,
      blocked: withRecovery(verificationBlock),
      baselineRelease: log.template.baselineRelease,
    };
  }

  // Only where the ledger has no outcome yet: one already there is the operator's, and stays.
  for (const { note, entry } of applied) {
    let outcome: Outcome = 'applied';
    if (entry.review) outcome = 'needs-review';
    else if (entry.alreadyApplied) outcome = 'superseded';
    runOutcomes.set(note.id, outcome);
  }
  let stack: StackSyncInfo | undefined;
  if (stackTarget) {
    const changed = formatStackChanges(stackTarget.plan.changes);
    // Always the release the project is now aligned with, even when nothing moved.
    stackRecord = stackRecordFor(log.stack, stackTarget.release, changed);
    stack = { ...stackInfo(stackTarget.plan, { release: stackTarget.release, changed }), stackFile: STACK_FILE };
  }
  persist(eligibleReleases);

  if (paused) {
    // The notes before the one needing adaptation, and the stack sync, are committed, verified and
    // recorded; that note is untouched and pending. No PR: the run is not finished.
    return {
      status: 'blocked',
      channel,
      branch,
      applied: applied.map((a) => a.entry),
      verification,
      blocked: withRecovery({ ...paused, keptEarlier: true }),
      baselineRelease: log.template.baselineRelease,
      ...(stack ? { stack } : {}),
    };
  }

  let pr: PrResult | undefined;
  // `branch` is named and is not the base: checked before the run started.
  if (wantsPR && (applied.length || stackSync) && branch) {
    const upTo = pending.ceiling ?? stackSync?.release;
    pr = pushAndCreatePR(projectDir, {
      branch,
      base: prBase,
      title: applied.length ? `Nestled upgrades up to ${upTo}` : `Align the Nestled stack with release ${upTo}`,
      body: prBody(applied.map((a) => a.entry), channel, pending.ceiling, stack),
    });
  }

  return {
    status: reviewReleaseId ? 'needs-review' : 'applied',
    channel,
    branch,
    applied: applied.map((a) => a.entry),
    verification,
    baselineRelease: log.template.baselineRelease,
    pr,
    ...(stack ? { stack } : {}),
  };
}
