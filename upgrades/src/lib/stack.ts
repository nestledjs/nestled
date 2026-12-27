import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { parse } from 'yaml';
import { compareReleaseId, Manifest, Release } from './manifest';
import { StackException, UpgradeLog } from './baseline';
import { computePending } from './pending';

/**
 * Stack alignment: every app cloned from the template runs the same versions of the same libraries.
 * Each feed release carries the stack it was tested with (`release.stack`: name -> exact version).
 * Alignment is align-if-present: a stack package is set to the stack version in every package.json
 * that already declares it, and never added where it is absent.
 */

export type Stack = Record<string, string>;

/** The dependency fields stack sync aligns. */
export const STACK_DEP_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies'] as const;
export type StackDepField = (typeof STACK_DEP_FIELDS)[number];

/** Directories whose immediate children may hold a package.json of their own. */
const WORKSPACE_DIRS = ['apps', 'libs', 'packages'];

/**
 * Specifiers that do not name a registry version, and so are never rewritten: workspace and local
 * links, catalogs, npm aliases (the alias's real package may differ), git and URL sources.
 */
const NON_REGISTRY = /^(?:workspace:|link:|file:|portal:|catalog:|npm:|git\+|git:|github:|https?:|\.{0,2}\/)/;

export function isAlignableSpecifier(specifier: unknown): specifier is string {
  return typeof specifier === 'string' && specifier.trim() !== '' && !NON_REGISTRY.test(specifier.trim());
}

/** Turn a native path into the forward-slash form the ledger and reports use. */
function toPosix(path: string): string {
  return path.split('\\').join('/');
}

function normalizeDir(path: string): string {
  const cleaned = toPosix(path).replace(/^\.\/+/, '').replace(/\/+$/, '');
  return cleaned === '' ? '.' : cleaned;
}

/** Whether a directory between `cwd` and `path` is a symlink (`path` itself is not checked). */
function throughLink(cwd: string, path: string): boolean {
  const expected = resolve(realpathSync(cwd), relative(cwd, dirname(path)));
  return realpathSync(dirname(path)) !== expected;
}

/**
 * The package.json files stack sync covers, relative to the project (forward slashes): the root,
 * and `apps/*`, `libs/*`, `packages/*` one level down. Symlinked files and directories are skipped:
 * writing through one would change a file outside the project.
 */
export function findStackManifests(projectDir: string): string[] {
  const candidates = ['package.json'];
  for (const dir of WORKSPACE_DIRS) {
    const absolute = join(projectDir, dir);
    if (!existsSync(absolute) || !lstatSync(absolute).isDirectory()) continue;
    for (const entry of readdirSync(absolute, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() || entry.name === 'node_modules') continue;
      candidates.push(`${dir}/${entry.name}/package.json`);
    }
  }
  return candidates.filter((rel) => {
    const absolute = join(projectDir, rel);
    if (!existsSync(absolute)) return false;
    if (lstatSync(absolute).isSymbolicLink()) return false;
    return !throughLink(projectDir, absolute);
  });
}

/** The exception covering `name` in the package.json at `manifest` (project-relative), if any. */
export function exceptionFor(
  exceptions: Record<string, StackException> | undefined,
  name: string,
  manifest: string,
): StackException | undefined {
  const exception = exceptions?.[name];
  if (!exception || typeof exception !== 'object') return undefined;
  const paths = Array.isArray(exception.paths) ? exception.paths.filter((p) => typeof p === 'string') : [];
  if (paths.length === 0) return exception;
  const dir = normalizeDir(dirname(manifest));
  const covered = paths.some((path) => {
    const scope = normalizeDir(path);
    return scope === '.' || dir === scope || dir.startsWith(`${scope}/`);
  });
  return covered ? exception : undefined;
}

type JsonObject = Record<string, unknown>;

/** `value` when it is a plain object, else undefined. */
function asObject(value: unknown): JsonObject | undefined {
  return value != null && typeof value === 'object' && !Array.isArray(value) ? (value as JsonObject) : undefined;
}

function readJson(path: string): JsonObject | null {
  try {
    return asObject(JSON.parse(readFileSync(path, 'utf8'))) ?? null;
  } catch {
    return null;
  }
}

/** The indentation a JSON file already uses, so a rewrite keeps it. */
function detectIndent(text: string): string | number {
  const match = /^[ \t]+(?=")/m.exec(text);
  if (!match) return 2;
  return match[0].includes('\t') ? '\t' : match[0].length;
}

export interface StackChange {
  manifest: string;
  field: StackDepField;
  name: string;
  from: string;
  to: string;
}

export interface StackSkip {
  manifest: string;
  name: string;
  specifier: string;
  reason: string;
}

export interface StackPlan {
  /** Absolute paths of the package.json files to rewrite, with their new contents. */
  writes: { path: string; contents: string }[];
  changes: StackChange[];
  /** Entries left alone because an exception covers them. */
  excepted: StackSkip[];
}

/** Work out what aligning the project with `stack` would write, without writing anything. */
export function planStackSync(
  projectDir: string,
  stack: Stack,
  exceptions?: Record<string, StackException>,
): StackPlan {
  const plan: StackPlan = { writes: [], changes: [], excepted: [] };
  for (const manifest of findStackManifests(projectDir)) {
    const absolute = join(projectDir, manifest);
    const text = readFileSync(absolute, 'utf8');
    const pkg = readJson(absolute);
    if (!pkg) continue;
    let changed = false;
    for (const field of STACK_DEP_FIELDS) {
      const deps = asObject(pkg[field]);
      if (!deps) continue;
      for (const name of Object.keys(deps)) {
        const target = stack[name];
        if (target == null) continue;
        const specifier = deps[name];
        if (!isAlignableSpecifier(specifier)) continue;
        if (exceptionFor(exceptions, name, manifest)) {
          plan.excepted.push({ manifest, name, specifier, reason: exceptions?.[name]?.reason ?? '' });
          continue;
        }
        if (specifier === target) continue;
        deps[name] = target;
        plan.changes.push({ manifest, field, name, from: specifier, to: target });
        changed = true;
      }
    }
    if (changed) {
      const trailing = text.endsWith('\n') ? '\n' : '';
      plan.writes.push({ path: absolute, contents: `${JSON.stringify(pkg, null, detectIndent(text))}${trailing}` });
    }
  }
  return plan;
}

/** `name@old→new`, one per distinct change, in the order first seen. */
export function formatStackChanges(changes: StackChange[]): string[] {
  return [...new Set(changes.map((change) => `${change.name}@${change.from}→${change.to}`))];
}

/** Release `id` from the manifest, matched by release-id order rather than by string. */
export function findRelease(manifest: Manifest, id: string | undefined): Release | undefined {
  if (!id) return undefined;
  return manifest.releases.find((release) => compareReleaseId(release.id, id) === 0);
}

/**
 * The release a project should be aligned with: the newest release on its channel, or its baseline
 * when that is further on (a project that moved from canary to stable is never pulled back).
 */
export function stackTargetRelease(manifest: Manifest, log: UpgradeLog): Release | undefined {
  const { ceiling, baseline } = computePending(manifest, log);
  let target = ceiling;
  if (baseline && (!target || compareReleaseId(baseline, target) > 0)) target = baseline;
  return findRelease(manifest, target);
}

/** Installed versions per importer, read from the project's lockfile. */
export interface LockfileVersions {
  file: string;
  /** Resolved version of `name` for the package.json in `importer` (`.` for the root). */
  version(importer: string, name: string): string | undefined;
}

/** Drop pnpm's peer suffixes: `19.3.0(react@19.3.0)` (v6+) and `19.3.0_react@19.3.0` (v5). */
function cleanPnpmVersion(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw === '') return undefined;
  if (raw.startsWith('link:') || raw.startsWith('file:')) return raw;
  return raw.split('(')[0].split('_')[0];
}

function pnpmVersions(file: string): LockfileVersions | null {
  let lock: JsonObject | undefined;
  try {
    lock = asObject(parse(readFileSync(file, 'utf8'), { maxAliasCount: 10000 }));
  } catch {
    return null;
  }
  if (!lock) return null;
  // A single-package lockfile before v9 lists the root's dependencies at the top level.
  const importers = asObject(lock.importers) ?? { '.': lock };
  return {
    file,
    version(importer, name) {
      const entry = asObject(importers[importer]);
      if (!entry) return undefined;
      for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
        const value = asObject(entry[field])?.[name];
        if (value == null) continue;
        return cleanPnpmVersion(asObject(value)?.version ?? value);
      }
      return undefined;
    },
  };
}

function npmVersions(file: string): LockfileVersions | null {
  const lock = readJson(file);
  const packages = asObject(lock?.packages);
  if (!packages) return null;
  return {
    file,
    version(importer, name) {
      const base = importer === '.' ? '' : `${importer}/`;
      const own = asObject(packages[`${base}node_modules/${name}`])?.version;
      if (typeof own === 'string') return own;
      const hoisted = asObject(packages[`node_modules/${name}`])?.version;
      return typeof hoisted === 'string' ? hoisted : undefined;
    },
  };
}

/** The project's lockfile versions (pnpm or npm), or null when there is none this can read. */
export function readLockfileVersions(projectDir: string): LockfileVersions | null {
  const pnpm = join(projectDir, 'pnpm-lock.yaml');
  if (existsSync(pnpm)) return pnpmVersions(pnpm);
  const npm = join(projectDir, 'package-lock.json');
  if (existsSync(npm)) return npmVersions(npm);
  return null;
}

export interface StackDriftEntry {
  manifest: string;
  field: StackDepField;
  name: string;
  declared: string;
  /** Lockfile-resolved version, when the lockfile lists it. */
  resolved?: string;
  /** What this entry should be: the stack version, or the exception's when one covers it. */
  expected: string;
  exception?: StackException;
  /** Whether the declared specifier or resolved version differs from `expected`. */
  drift: boolean;
}

export interface StackDriftReport {
  entries: StackDriftEntry[];
  lockfile?: string;
}

/**
 * Compare every declared stack package with the stack, by declared specifier and by lockfile-resolved
 * version. An entry covered by an exception is compared with the exception's version when it gives
 * one, and otherwise never counts as drift. Non-registry specifiers (`workspace:`, `link:`, ...) are
 * left out, as sync leaves them alone.
 */
export function stackDrift(
  projectDir: string,
  stack: Stack,
  exceptions?: Record<string, StackException>,
): StackDriftReport {
  const lock = readLockfileVersions(projectDir);
  const entries: StackDriftEntry[] = [];
  for (const manifest of findStackManifests(projectDir)) {
    const pkg = readJson(join(projectDir, manifest));
    if (!pkg) continue;
    const importer = normalizeDir(dirname(manifest));
    for (const field of STACK_DEP_FIELDS) {
      const deps = asObject(pkg[field]);
      if (!deps) continue;
      for (const [name, declared] of Object.entries(deps)) {
        const target = stack[name];
        if (target == null || !isAlignableSpecifier(declared)) continue;
        const exception = exceptionFor(exceptions, name, manifest);
        const expected = exception ? (exception.version ?? '') : target;
        // A peer dependency is never installed for its own importer, so only its specifier is compared.
        const resolved = field === 'peerDependencies' ? undefined : lock?.version(importer, name);
        const drift = expected === '' ? false : declared !== expected || (resolved != null && resolved !== expected);
        entries.push({ manifest, field, name, declared, resolved, expected: expected || target, exception, drift });
      }
    }
  }
  return { entries, lockfile: lock ? relative(projectDir, lock.file) : undefined };
}
