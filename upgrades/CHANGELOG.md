# Changelog

## 0.6.0

`apply` now keeps the notes that applied cleanly when a later one needs adaptation, aligns
overrides, and writes a stack file; each is a change a user will notice, hence a minor version.

- **Overrides follow the stack.** The stack sync also aligns root overrides of a stack package that
  hold an exact version: `pnpm.overrides`, `overrides` and `resolutions` in the root `package.json`,
  and `overrides:` in `pnpm-workspace.yaml` (edited in place, comments kept). Before, such an
  override silently kept every install on the old version. An override is never added. Selector keys
  (`foo>react`, `react@<19`), values that are not an exact version (ranges, `npm:` aliases, `$`
  references, nested objects), and overrides of a package with any `stackExceptions` entry (an
  override applies to the whole install, so a path-scoped exception counts) are left alone and
  listed in the output.
- **Installs work under `CI=true`.** The install after a manifest change runs
  `pnpm install --no-frozen-lockfile` (Yarn: `YARN_ENABLE_IMMUTABLE_INSTALLS=false`). pnpm's CI
  default of a frozen lockfile refused exactly the lockfile update the install exists to make.
- **`actionlint` is optional for verification.** A verification command that runs `actionlint` is
  skipped, with a warning, when `actionlint` is not on PATH, instead of failing the whole apply. When
  it is installed it runs as before.
- **`.nestled/stack.yaml`.** Once the project is aligned with a release's stack (synced by this run,
  or already aligned), `apply` writes that stack to `.nestled/stack.yaml`, in the template's
  `.nestled-updates/stack.yaml` format (`schemaVersion: 1`, `packages`), for the template's
  `check-stack` to read. Bookkeeping like the ledger: left uncommitted, commit them together.
- **No more all-or-nothing on a note needing adaptation.** When a note's patch does not apply, its
  package bump fails, or its area is forked, the run stops at that note, as before, but keeps the
  notes before it: their commits stay, the stack sync for the release the baseline ends on runs, and
  verification runs; their outcomes, the baseline and the `stack:` record are written. The stopped
  note is taken out completely (each path it touched goes back to the last kept commit) and stays
  pending; `apply` exits non-zero and lists what it kept. When the note cannot be taken out cleanly
  (a step committed or left other changes), when verification fails, or when the stack sync fails,
  the whole run is rolled back as before. No PR is opened for a run that stopped.

## 0.5.0

- **Stack sync.** Feed releases can carry a `stack` (package name -> exact version, copied from the
  template's `.nestled-updates/stack.yaml`). After applying pending notes, `apply` aligns the project
  with the stack of the release its baseline ends on: every `dependencies`, `devDependencies` and
  `peerDependencies` entry naming a stack package, in the root `package.json` and in `apps/*`,
  `libs/*` and `packages/*` one level down, is set to the exact stack version. Nothing is ever added;
  `workspace:`, `link:`, `file:` and other non-registry specifiers, and `pnpm.overrides`, are left
  alone. Only when something changed does it install, commit (`Sync Nestled stack to release <id>`)
  and verify; a failure rolls the run back. The sync is recorded under `stack:` in
  `.nestled/upgrade-log.yaml`.
- **Stack exceptions.** `stackExceptions` in `.nestled/upgrade-log.yaml` keeps a package at another
  version, for the whole project or for package.json files under given `paths`, with a reason.
- **Drift.** New `nestled-update stack` command, and a drift section at the end of `status`: each
  declared stack package whose specifier or lockfile-resolved version differs, and the active
  exceptions. Read-only; `status` still works without the feed.
- With nothing pending, a stack sync that can't run (dirty tree without `--allow-dirty`, detached
  HEAD, git operation in progress) is reported instead of failing `apply`.
- The manifest parser accepts `stack` on a release and rejects a stack version that is not exact.
  Manifests without `stack` work as before.

## 0.4.0

- `apply` works on the checked-out branch; it switches only with `--branch`. It never overwrites an
  outcome already recorded in the ledger and never records `blocked`.
