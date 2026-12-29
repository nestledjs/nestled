import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { isMap, isScalar, parse, parseDocument, stringify } from 'yaml';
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

/**
 * Directories searched, at any depth, for package.json files: the same set the template's
 * `scripts/check-stack.ts` checks, so sync aligns every manifest the check holds to the stack.
 */
const WORKSPACE_DIRS = ['apps', 'libs', 'packages', 'tools'];

/**
 * Directories never searched: dependency installs, build output (a framework build can write a
 * package.json of its own) and caches. Hidden directories are skipped too. Matches check-stack.
 */
const SKIPPED_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage', 'tmp', '.nx', '.cache']);

/** Packages Expo manages (`npx expo install`); never part of the stack, so never aligned. Matches check-stack. */
export function isExpoManaged(name: string): boolean {
  return (
    name === 'expo' ||
    name.startsWith('expo-') ||
    name === 'react-native' ||
    name.startsWith('react-native-') ||
    name.startsWith('@expo/') ||
    name === 'babel-preset-expo'
  );
}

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

/** An exception path as a folder: `apps/mobile/**`, `apps/mobile/` and `./apps/mobile` all mean `apps/mobile`. */
function exceptionFolder(path: string): string {
  return normalizeDir(toPosix(path).trim().replace(/(?:\/\*\*)+\/*$/, ''));
}

/** Whether a directory between `cwd` and `path` is a symlink (`path` itself is not checked). */
function throughLink(cwd: string, path: string): boolean {
  const expected = resolve(realpathSync(cwd), relative(cwd, dirname(path)));
  return realpathSync(dirname(path)) !== expected;
}

/**
 * The package.json files stack sync covers, relative to the project (forward slashes): the root, and
 * every package.json at any depth under `apps/`, `libs/`, `packages/` and `tools/`, skipping
 * `node_modules`, build output, caches and hidden directories (the same discovery as the template's
 * check-stack). Symlinked files and directories are skipped: writing through one would change a file
 * outside the project.
 */
export function findStackManifests(projectDir: string): string[] {
  const candidates = ['package.json'];
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(join(projectDir, dir), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isDirectory()) {
        if (SKIPPED_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
        walk(`${dir}/${entry.name}`);
      } else if (entry.isFile() && entry.name === 'package.json') {
        candidates.push(`${dir}/${entry.name}`);
      }
    }
  };
  for (const dir of WORKSPACE_DIRS) {
    const absolute = join(projectDir, dir);
    if (!existsSync(absolute) || !lstatSync(absolute).isDirectory()) continue;
    walk(dir);
  }
  return candidates.filter((rel) => {
    const absolute = join(projectDir, rel);
    if (!existsSync(absolute)) return false;
    if (lstatSync(absolute).isSymbolicLink()) return false;
    return !throughLink(projectDir, absolute);
  });
}

/** An exception's folders; a missing, null or empty `paths:` (none) means the whole project. */
function exceptionPaths(exception: StackException): string[] {
  return Array.isArray(exception.paths)
    ? exception.paths.filter((p): p is string => typeof p === 'string' && p.trim() !== '')
    : [];
}

/** The exception covering `name` in the package.json at `manifest` (project-relative), if any. */
export function exceptionFor(
  exceptions: Record<string, StackException> | undefined,
  name: string,
  manifest: string,
): StackException | undefined {
  const exception = exceptions?.[name];
  if (!exception || typeof exception !== 'object') return undefined;
  const paths = exceptionPaths(exception);
  if (paths.length === 0) return exception;
  const dir = normalizeDir(dirname(manifest));
  const covered = paths.some((path) => {
    const scope = exceptionFolder(path);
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

/** The root-level override maps stack sync aligns, by where they live. */
export const STACK_OVERRIDE_FIELDS = ['pnpm.overrides', 'overrides', 'resolutions'] as const;
export type StackOverrideField = (typeof STACK_OVERRIDE_FIELDS)[number];

export interface StackChange {
  manifest: string;
  field: StackDepField | StackOverrideField;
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
  /** Absolute paths of the files to rewrite (package.json, pnpm-workspace.yaml), with their new contents. */
  writes: { path: string; contents: string }[];
  changes: StackChange[];
  /** Entries left alone because an exception covers them. */
  excepted: StackSkip[];
  /**
   * Overrides of a stack package left alone because aligning them is not clearly safe: a value that
   * is not an exact version (a range, an `npm:` alias, a `$` reference, a nested object), or a key
   * with a selector (`foo>react`, `react@<19`, a yarn glob path). `name` is the override's key.
   */
  overridesSkipped: StackSkip[];
  /** Packages not moved down, because a later release in the window raises them (see `StackHold`). */
  held: StackHold[];
  /**
   * The stack the plan aligns the project with: the release's, with each held package at its held
   * version. This is what `.nestled/stack.yaml` records, so check-stack agrees with the manifests.
   */
  stack: Stack;
}

/** An exact version: 1.2.3, with an optional prerelease and build. */
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/** A package name with nothing else: `react`, `@types/react`; no `>`, `@range` or `/`-path selector. */
const BARE_NAME = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i;

/** The name a selector override key applies to, for reporting: `foo>react` -> `react`, `react@<19` -> `react`. */
function overrideTarget(key: string): string {
  const last = key.split('>').pop() ?? key;
  const unglobbed = last.replace(/^(?:\*\*\/)+/, '');
  const at = unglobbed.indexOf('@', 1);
  return at > 0 ? unglobbed.slice(0, at) : unglobbed;
}

type OverrideDecision =
  | { kind: 'ignore' }
  | { kind: 'align'; to: string }
  | { kind: 'aligned' }
  | { kind: 'excepted'; reason: string }
  | { kind: 'skip'; reason: string };

/**
 * What to do with one override entry. Only a bare-name key for a stack package whose value is an exact
 * version is ever changed. An override applies to the whole install, whichever package.json pulls the
 * package in, so any exception for the package leaves it alone, a path-scoped one included.
 */
function decideOverride(
  key: string,
  value: unknown,
  stack: Stack,
  exceptions: Record<string, StackException> | undefined,
): OverrideDecision {
  const bare = BARE_NAME.test(key);
  const name = bare ? key : overrideTarget(key);
  const target = stack[name];
  if (target == null) return { kind: 'ignore' };
  if (!bare) return { kind: 'skip', reason: 'the key has a selector; left alone' };
  const exception = exceptions?.[name];
  if (exception && typeof exception === 'object') {
    const scoped = exceptionPaths(exception).length > 0;
    const coversRoot = !scoped || exceptionFor(exceptions, name, 'package.json');
    return coversRoot
      ? { kind: 'excepted', reason: exception.reason ?? '' }
      : { kind: 'skip', reason: `a stackExceptions entry covers ${exceptionPaths(exception).join(', ')}, and an override applies to the whole install` };
  }
  if (typeof value !== 'string' || !EXACT_VERSION.test(value.trim())) {
    return { kind: 'skip', reason: 'the value is not an exact version; left alone' };
  }
  return value.trim() === target ? { kind: 'aligned' } : { kind: 'align', to: target };
}

/** Align the override map `overrides` (in place), recording what changed or was left alone. */
function alignOverrides(
  overrides: JsonObject,
  field: StackOverrideField,
  manifest: string,
  stack: Stack,
  exceptions: Record<string, StackException> | undefined,
  plan: StackPlan,
): boolean {
  let changed = false;
  for (const [key, value] of Object.entries(overrides)) {
    const decision = decideOverride(key, value, stack, exceptions);
    const specifier = typeof value === 'string' ? value : JSON.stringify(value);
    if (decision.kind === 'align') {
      overrides[key] = decision.to;
      plan.changes.push({ manifest, field, name: key, from: specifier, to: decision.to });
      changed = true;
    } else {
      noteLeftAlone(plan, decision, `${manifest} ${field}`, key, specifier);
    }
  }
  return changed;
}

/** Record an override that was excepted or skipped (an aligned or unrelated one needs nothing). */
function noteLeftAlone(plan: StackPlan, decision: OverrideDecision, where: string, name: string, specifier: string): void {
  if (decision.kind === 'excepted') plan.excepted.push({ manifest: where, name, specifier, reason: decision.reason });
  if (decision.kind === 'skip') plan.overridesSkipped.push({ manifest: where, name, specifier, reason: decision.reason });
}

/** The root package.json's override maps, by field. */
function rootOverrideMaps(pkg: JsonObject): [StackOverrideField, JsonObject][] {
  const maps: [StackOverrideField, JsonObject | undefined][] = [
    ['pnpm.overrides', asObject(asObject(pkg.pnpm)?.overrides)],
    ['overrides', asObject(pkg.overrides)],
    ['resolutions', asObject(pkg.resolutions)],
  ];
  return maps.filter((entry): entry is [StackOverrideField, JsonObject] => entry[1] != null);
}

/**
 * `overrides:` in pnpm-workspace.yaml (pnpm 10 reads them there as well as from package.json),
 * edited through the YAML document so comments and layout survive.
 */
function planWorkspaceOverrides(
  projectDir: string,
  stack: Stack,
  exceptions: Record<string, StackException> | undefined,
  plan: StackPlan,
): void {
  const file = 'pnpm-workspace.yaml';
  const absolute = join(projectDir, file);
  const doc = readWorkspaceYaml(absolute);
  const overrides = doc?.get('overrides', true);
  if (!doc || !isMap(overrides)) return;
  let changed = false;
  for (const pair of overrides.items) {
    if (!isScalar(pair.key)) continue;
    const key = String(pair.key.value);
    const value = isScalar(pair.value) ? pair.value.value : pair.value;
    const decision = decideOverride(key, value, stack, exceptions);
    const specifier = String(value);
    if (decision.kind === 'align' && isScalar(pair.value)) {
      pair.value.value = decision.to;
      plan.changes.push({ manifest: file, field: 'overrides', name: key, from: specifier, to: decision.to });
      changed = true;
    } else {
      noteLeftAlone(plan, decision, `${file} overrides`, key, specifier);
    }
  }
  if (changed) plan.writes.push({ path: absolute, contents: doc.toString() });
}

/** pnpm-workspace.yaml as an editable document, or null when absent, linked or not valid YAML. */
function readWorkspaceYaml(absolute: string): ReturnType<typeof parseDocument> | null {
  if (!existsSync(absolute) || lstatSync(absolute).isSymbolicLink()) return null;
  try {
    const doc = parseDocument(readFileSync(absolute, 'utf8'));
    return doc.errors.length ? null : doc;
  } catch {
    return null;
  }
}

/**
 * A library published from the project (not `private`, with a `publishConfig`) states the ranges it
 * supports in `dependencies` and `peerDependencies`, so only its devDependencies are aligned, as the
 * template's check-stack checks only those.
 */
function isPublished(pkg: JsonObject): boolean {
  return pkg.private !== true && pkg.publishConfig !== undefined;
}

/** The dependency fields of `pkg` that are held to the stack. */
function stackFieldsOf(pkg: JsonObject): readonly StackDepField[] {
  return isPublished(pkg) ? ['devDependencies'] : STACK_DEP_FIELDS;
}

/** The version a plain specifier names: `1.2.3`, `^1.2.3`, `~1.2.3`, `=1.2.3`; undefined for any other range. */
export function specifierVersion(specifier: unknown): string | undefined {
  if (typeof specifier !== 'string') return undefined;
  const match = /^[\^~=]?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\+[0-9A-Za-z.-]+)?$/.exec(specifier.trim());
  return match?.[1];
}

/** -1, 0 or 1, as `a` sorts before, with or after `b`. */
function sign(a: number | string, b: number | string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** Precedence of one prerelease identifier pair: numeric ones numerically, and below alphanumeric ones. */
function compareIdentifiers(p: string, q: string): number {
  const pn = /^\d+$/.test(p);
  const qn = /^\d+$/.test(q);
  if (pn && qn) return sign(Number(p), Number(q));
  if (pn !== qn) return pn ? -1 : 1;
  return sign(p, q);
}

/** Precedence of two prerelease tags (identifier lists); no tag at all sorts after any tag. */
function comparePrerelease(x: string[], y: string[]): number {
  if (!x.length || !y.length) return sign(y.length, x.length);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if (x[i] === undefined || y[i] === undefined) return x[i] === undefined ? -1 : 1;
    const order = compareIdentifiers(x[i], y[i]);
    if (order) return order;
  }
  return 0;
}

/** Semver precedence of two exact versions (build metadata ignored): -1, 0 or 1. */
export function compareVersions(a: string, b: string): number {
  const split = (version: string) => {
    const [core, ...pre] = version.split('+')[0].split('-');
    return { core: core.split('.').map(Number), pre: pre.length ? pre.join('-').split('.') : [] };
  };
  const x = split(a);
  const y = split(b);
  for (let i = 0; i < 3; i++) {
    const order = sign(x.core[i] ?? 0, y.core[i] ?? 0);
    if (order) return order;
  }
  return comparePrerelease(x.pre, y.pre);
}

/**
 * A stack package not moved down to the release's version, because the project is already past it and
 * a later release in the same run's window raises it anyway: aligning would downgrade it now only for
 * the next run to raise it again.
 */
export interface StackHold {
  name: string;
  /** The version the project is aligned to instead (its own, at most the later release's). */
  version: string;
  /** The version the release's stack lists. */
  stackVersion: string;
  /** The later release that raises it, and to what. */
  raisedBy: { release: string; version: string };
}

export interface StackPlanOptions {
  /**
   * The newest release past the one being aligned with, up to the channel's ceiling, that carries a
   * stack: where the project is headed. A package it raises is never moved down meanwhile.
   */
  ahead?: { release: string; stack: Stack };
}

/** Work out what aligning the project with `stack` would write, without writing anything. */
export function planStackSync(
  projectDir: string,
  stack: Stack,
  exceptions?: Record<string, StackException>,
  options: StackPlanOptions = {},
): StackPlan {
  const plan: StackPlan = { writes: [], changes: [], excepted: [], overridesSkipped: [], held: [], stack: { ...stack } };
  const manifests = findStackManifests(projectDir)
    .map((manifest) => {
      const absolute = join(projectDir, manifest);
      return { manifest, absolute, text: readFileSync(absolute, 'utf8'), pkg: readJson(absolute) };
    })
    .filter((entry): entry is typeof entry & { pkg: JsonObject } => entry.pkg != null);
  /** Each alignable declaration of a stack package in one manifest. */
  const declarationsIn = ({ manifest, pkg }: (typeof manifests)[number]) =>
    stackFieldsOf(pkg).flatMap((field) => {
      const deps = asObject(pkg[field]);
      if (!deps) return [];
      return Object.entries(deps)
        .filter((entry): entry is [string, string] => {
          const [name, specifier] = entry;
          return stack[name] != null && !isExpoManaged(name) && isAlignableSpecifier(specifier);
        })
        .map(([name, specifier]) => ({ field, deps, name, specifier, excepted: !!exceptionFor(exceptions, name, manifest) }));
    });
  holdBackDowngrades(plan, manifests.flatMap(declarationsIn), options.ahead);
  const target = plan.stack;
  for (const entry of manifests) {
    const { manifest, absolute, text, pkg } = entry;
    let changed = false;
    for (const { field, deps, name, specifier, excepted } of declarationsIn(entry)) {
      if (excepted) {
        plan.excepted.push({ manifest, name, specifier, reason: exceptions?.[name]?.reason ?? '' });
        continue;
      }
      if (specifier === target[name]) continue;
      deps[name] = target[name];
      plan.changes.push({ manifest, field, name, from: specifier, to: target[name] });
      changed = true;
    }
    // Overrides are read from the root manifest only; an override of a stack package that still names
    // the old version would hold every install of it there, whatever the dependency fields say.
    if (manifest === 'package.json') {
      for (const [field, overrides] of rootOverrideMaps(pkg)) {
        if (alignOverrides(overrides, field, manifest, target, exceptions, plan)) changed = true;
      }
    }
    if (changed) {
      const trailing = text.endsWith('\n') ? '\n' : '';
      plan.writes.push({ path: absolute, contents: `${JSON.stringify(pkg, null, detectIndent(text))}${trailing}` });
    }
  }
  planWorkspaceOverrides(projectDir, target, exceptions, plan);
  return plan;
}

/**
 * Hold a stack package at the project's own version rather than move it down to the release's, when
 * a later release in the window (`ahead`) raises it past the release's version: in `plan.stack` it is
 * set to the highest version the project declares, capped at the later release's.
 */
function holdBackDowngrades(
  plan: StackPlan,
  declarations: { name: string; specifier: string; excepted: boolean }[],
  ahead: StackPlanOptions['ahead'],
): void {
  if (!ahead) return;
  const highest = new Map<string, string>();
  for (const { name, specifier, excepted } of declarations) {
    const version = specifierVersion(specifier);
    if (excepted || !version) continue;
    const current = highest.get(name);
    if (!current || compareVersions(version, current) > 0) highest.set(name, version);
  }
  for (const [name, own] of highest) {
    const stackVersion = plan.stack[name];
    const later = ahead.stack[name];
    if (!later || compareVersions(later, stackVersion) <= 0 || compareVersions(own, stackVersion) <= 0) continue;
    const version = compareVersions(own, later) > 0 ? later : own;
    plan.stack[name] = version;
    plan.held.push({ name, version, stackVersion, raisedBy: { release: ahead.release, version: later } });
  }
}

/** `name kept at x (release lists y; release z raises it to w)`, for reports. */
export function formatStackHolds(holds: StackHold[], release: string): string[] {
  return holds.map(
    (hold) =>
      `${hold.name} kept at ${hold.version}, not moved down to ${hold.stackVersion} (release ${release}): ` +
      `release ${hold.raisedBy.release} raises it to ${hold.raisedBy.version}`,
  );
}

/** `key (value): reason` for each override stack sync left alone, for reports. */
export function formatOverrideSkips(skips: StackSkip[]): string[] {
  return skips.map((skip) => `${skip.manifest} ${skip.name} (${skip.specifier}): ${skip.reason}`);
}

/** Where `apply` writes the stack a project is aligned with; read by the template's check-stack. */
export const STACK_FILE = '.nestled/stack.yaml';

/**
 * The contents of `.nestled/stack.yaml` for `release`: the same format as the template's
 * `.nestled-updates/stack.yaml` (`schemaVersion: 1` and a `packages` map of exact versions), so the
 * template's `check-stack` can hold the project to it.
 */
export function stackFileContents(release: string, stack: Stack, held: StackHold[] = []): string {
  const header = [
    `# The Nestled stack this project is aligned with: release ${release} of the upgrade feed.`,
    '# Written by `npx @nestledjs/upgrades apply`; do not edit by hand, it is rewritten on every apply.',
    '# To keep a package at another version, add a stackExceptions entry, with a reason, to',
    '# .nestled/upgrade-log.yaml.',
    ...formatStackHolds(held, release).map((line) => `# ${line}.`),
  ];
  return `${header.join('\n')}\n${stringify({ schemaVersion: 1, packages: { ...stack } })}`;
}

/** Write `.nestled/stack.yaml` for `release`, unless it already says exactly that. Returns whether it wrote. */
export function writeStackFile(projectDir: string, release: string, stack: Stack, held: StackHold[] = []): boolean {
  const file = join(projectDir, STACK_FILE);
  const contents = stackFileContents(release, stack, held);
  if (existsSync(file) && lstatSync(file).isSymbolicLink()) return false;
  if (existsSync(file) && readFileSync(file, 'utf8') === contents) return false;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, contents, 'utf8');
  return true;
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
  /** The package.json (project-relative); for an override, also the field: `package.json pnpm.overrides`. */
  manifest: string;
  field: StackDepField | StackOverrideField;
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
    for (const field of stackFieldsOf(pkg)) {
      const deps = asObject(pkg[field]);
      if (!deps) continue;
      for (const [name, declared] of Object.entries(deps)) {
        const target = stack[name];
        if (target == null || isExpoManaged(name) || !isAlignableSpecifier(declared)) continue;
        const exception = exceptionFor(exceptions, name, manifest);
        const expected = exception ? (exception.version ?? '') : target;
        // A peer dependency is never installed for its own importer, so only its specifier is compared.
        const resolved = field === 'peerDependencies' ? undefined : lock?.version(importer, name);
        const drift = expected === '' ? false : declared !== expected || (resolved != null && resolved !== expected);
        entries.push({ manifest, field, name, declared, resolved, expected: expected || target, exception, drift });
      }
    }
    if (manifest === 'package.json') {
      for (const [field, overrides] of rootOverrideMaps(pkg)) {
        entries.push(...overrideDrift(`${manifest} ${field}`, field, Object.entries(overrides), stack, exceptions));
      }
    }
  }
  entries.push(...workspaceOverrideDrift(projectDir, stack, exceptions));
  return { entries, lockfile: lock ? relative(projectDir, lock.file) : undefined };
}

/**
 * Root overrides compared the way sync aligns them: a bare-name override of a stack package holding an
 * exact version is drift when it differs from the stack. Overrides sync leaves alone (selector keys,
 * ranges, excepted packages) are not listed.
 */
function overrideDrift(
  where: string,
  field: StackOverrideField,
  overrides: [string, unknown][],
  stack: Stack,
  exceptions: Record<string, StackException> | undefined,
): StackDriftEntry[] {
  const entries: StackDriftEntry[] = [];
  for (const [name, value] of overrides) {
    const decision = decideOverride(name, value, stack, exceptions);
    if (decision.kind !== 'align' && decision.kind !== 'aligned') continue;
    const declared = typeof value === 'string' ? value : JSON.stringify(value);
    entries.push({ manifest: where, field, name, declared, expected: stack[name], drift: decision.kind === 'align' });
  }
  return entries;
}

/** `overrides:` in pnpm-workspace.yaml, compared like the root package.json's. */
function workspaceOverrideDrift(
  projectDir: string,
  stack: Stack,
  exceptions: Record<string, StackException> | undefined,
): StackDriftEntry[] {
  const overrides = asObject(readWorkspaceYaml(join(projectDir, 'pnpm-workspace.yaml'))?.toJS()?.overrides);
  return overrides ? overrideDrift('pnpm-workspace.yaml overrides', 'overrides', Object.entries(overrides), stack, exceptions) : [];
}
