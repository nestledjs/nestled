import { readFileSync } from 'node:fs';
import { parse } from 'yaml';

/**
 * The published upgrade feed. A single manifest lists every release in order,
 * plus a pointer per channel naming the newest release that channel should
 * have. A consumer on channel C applies every release with
 * `baseline < release.id <= channels[C]`.
 *
 * See docs/DISTRIBUTION-SPEC.md in the nestled-upgrader repo for the full model.
 */

export type DeliveryType = 'code-patch' | 'package-release' | 'hybrid' | 'intent-only';

export interface PackageRelease {
  name: string;
  /** Target version to install; absent (with no versionRange) means pending. */
  targetVersion?: string;
  versionRange?: string;
  /** Optional explicit manifest paths (relative to the project) to update. */
  manifests?: string[];
}

export interface UpgradeNote {
  id: string;
  title: string;
  delivery: DeliveryType;
  /** Human/agent-facing description of the change to make. */
  intent: string;
  /** Coarse subsystem tag (auth, billing, database, …) for forked-area gating. */
  area?: string;
  /** Hints only — not an authoritative file list. */
  affectedPaths?: string[];
  /** Repo path of the `.diff` within the template feed, for `code-patch`/`hybrid`. */
  patch?: string;
  /** For `package-release` and `hybrid`. */
  packageReleases?: PackageRelease[];
  /**
   * Present when this note has a component no diff can express — the change is a pattern to
   * apply against the consumer's own, necessarily-different content (e.g. "annotate the
   * calendar-day columns in your own schema.prisma"), not a text one repo's diff can carry to
   * another. Orthogonal to `delivery`: a `hybrid` note can bump packages, apply a patch, AND
   * still need this, when a release couples a mechanical change to a judgment call the template
   * author cannot make on the consumer's behalf. For a pure `intent-only` note this is the whole
   * task; `intent` still carries the why, `review` carries the reviewer-facing instructions.
   */
  review?: string;
  /**
   * Commands to run after this note applies, in place of the consumer's auto-detected
   * `lint`/`test` scripts. Prefer this whenever the full suite needs infrastructure (a database,
   * Docker) that an unattended rollout can't assume is running, or would otherwise catch
   * unrelated pre-existing failures rather than this specific change.
   */
  verification?: string[];
}

export interface Release {
  /** Sortable id, date-based recommended, e.g. "2026.07.1". */
  id: string;
  date?: string;
  title?: string;
  /** nestled-template commit this release corresponds to. */
  templateCommit?: string;
  notes: UpgradeNote[];
  /**
   * The Nestled stack this release was tested with: package name -> exact version. A snapshot of
   * the template's `.nestled-updates/stack.yaml` at publish time. After applying, `apply` aligns
   * every package.json that already declares one of these packages to its version (it never adds
   * one). Absent on releases published before the stack existed.
   */
  stack?: Record<string, string>;
}

export interface Manifest {
  schemaVersion: number;
  generatedAt?: string;
  /** channel name -> newest release id that channel should have. */
  channels: Record<string, string>;
  releases: Release[];
}

export const SUPPORTED_SCHEMA_VERSION = 1;

/** An exact version: `1.2.3`, optionally with a prerelease and build (`1.2.3-rc.1+abc`). No ranges. */
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export function isExactVersion(version: unknown): version is string {
  return typeof version === 'string' && EXACT_VERSION.test(version);
}

function validateStack(releaseId: string, stack: unknown): void {
  if (stack == null) return;
  if (typeof stack !== 'object' || Array.isArray(stack)) {
    throw new Error(`Release ${releaseId} has a \`stack\` that is not a map of package names to versions.`);
  }
  for (const [name, version] of Object.entries(stack as Record<string, unknown>)) {
    if (!isExactVersion(version)) {
      throw new Error(
        `Release ${releaseId} stack entry ${name}: ${JSON.stringify(version)} is not an exact version (e.g. "1.2.3").`,
      );
    }
  }
}

export function parseManifest(text: string): Manifest {
  const raw = parse(text) as Partial<Manifest> | null;
  if (!raw || typeof raw !== 'object') {
    throw new Error('Manifest is empty or not an object.');
  }
  if (raw.schemaVersion !== SUPPORTED_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported manifest schemaVersion ${String(raw.schemaVersion)} (expected ${SUPPORTED_SCHEMA_VERSION}).`,
    );
  }
  if (!raw.channels || typeof raw.channels !== 'object') {
    throw new Error('Manifest is missing a `channels` map.');
  }
  if (!Array.isArray(raw.releases)) {
    throw new Error('Manifest is missing a `releases` array.');
  }
  for (const release of raw.releases) {
    if (!release || typeof release.id !== 'string') {
      throw new Error('Every release must have a string `id`.');
    }
    if (release.notes != null && !Array.isArray(release.notes)) {
      throw new Error(`Release ${release.id} has a non-array \`notes\`.`);
    }
    release.notes = release.notes ?? [];
    validateStack(release.id, release.stack);
    if (release.stack == null) delete release.stack;
  }
  return raw as Manifest;
}

export function loadManifestFromFile(filePath: string): Manifest {
  return parseManifest(readFileSync(filePath, 'utf8'));
}

/**
 * Compare two release ids by numeric segments so that "2026.07.10" sorts after
 * "2026.07.2" (plain string compare would get that wrong). Non-digit runs are
 * treated as separators. Returns -1, 0, or 1.
 */
export function compareReleaseId(a: string, b: string): number {
  const segsA = a.split(/[^0-9]+/).filter(Boolean).map(Number);
  const segsB = b.split(/[^0-9]+/).filter(Boolean).map(Number);
  const len = Math.max(segsA.length, segsB.length);
  for (let i = 0; i < len; i++) {
    const x = segsA[i] ?? 0;
    const y = segsB[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}
