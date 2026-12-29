# @nestledjs/upgrades

`nestled-update` — apply Nestled template upgrades to a cloned project.

A project created from `nestled-template` uses this package to pull published
upgrades from its channel and apply them, tracking what it has already received
in `.nestled/upgrade-log.yaml`. Note **authoring** stays private (only the
template maintainer produces upgrades); every clone only ever consumes.

## Model

- **Manifest** — the published feed: an ordered list of releases plus a pointer
  per channel (`canary`, `stable`). A clone on channel `C` applies every release
  with `baseline < release.id <= channels[C]`. Canary points ahead of stable, so
  the maintainer's fleet validates a release before the world sees it.
- **Baseline** — each clone remembers the release it started from. Fresh clones
  read it from a committed `.nestled/template-version` stamp; `nestled-update
  init` records it, and each apply advances it.

See `docs/DISTRIBUTION-SPEC.md` in the nestled-upgrader repo for the full design.

## Delivery types

- **`code-patch`** — a `.diff` applied via `git apply`, falling back to `--3way`.
- **`package-release`** — bumps named packages in `package.json` and regenerates
  the lockfile locally; never diffs a lockfile.
- **`hybrid`** — both of the above.
- **`intent-only`** — no patch, no package bump. The change is a pattern to
  apply against the consumer's own content that no diff can carry, because
  every consumer's content differs (e.g. "annotate the calendar-day columns in
  your own `schema.prisma`"). `intent` explains why; a separate `review` field
  carries the reviewer-facing instructions for what to actually go do.

Any note — regardless of delivery type — may also carry `review`. It's
orthogonal to delivery: a `hybrid` note can bump a package, apply a patch, AND
still need a human judgment call the template author can't make on the
consumer's behalf. When `review` is present, `apply` still performs the
mechanical part (if any) and commits it, but:

- the note's outcome is recorded as `needs-review`, not `applied`
- the baseline is held **just below** the release containing that note, even
  though its mechanical part succeeded — advancing past it would make the
  review permanently unrecoverable, since a release below baseline is never
  re-offered by `check`/`apply` regardless of the note's own status
- later releases in the same channel are left pending rather than applied on
  top of unreviewed work
- `check` and `apply` keep re-surfacing the `review` text on every future run
  until it's resolved

Resolve it the same way a `blocked` note is resolved: do the reviewed work,
then hand-edit `.nestled/upgrade-log.yaml` to set that note's status to a
terminal outcome (`applied`, or `not-applicable` if it doesn't apply to this
project). The next `apply` picks up where it left off.

## What `apply` changes, and what it never touches

`apply` is safe to run on the branch where you recorded outcomes, which is
usually your own PR branch. It's the step that moves `baselineRelease` and
`lastReviewedCommit` forward once you've recorded every note in a release.

- **It works on the checked-out branch.** It never switches, creates or checks
  out a branch unless you pass `--branch` (`nestled-update/<channel>-<ceiling>`)
  or `--branch <name>`. This changed in 0.4.0: earlier versions always switched
  to `nestled-update/<channel>-<ceiling>`. On any run where notes are still
  pending, including a later run after you've recorded some outcomes, `apply`
  applies them and commits each one on the current branch.
- **It refuses up front what it couldn't finish cleanly.** Before applying or
  recording anything, it stops with an error:
  - on a detached HEAD without `--branch` (check out a branch, or pass `--branch`);
  - with `--pr` (or `autoPR`) on a long-lived branch: the PR base, `main`,
    `master`, `develop`, `staging`, or origin's default branch. Pass `--branch`
    to open the PR from an upgrade branch;
  - with `--branch` naming an existing branch whose ledger differs from the
    current one. It switches back and changes nothing.
- **It rolls back only its own work.** A failed run undoes the commits it and its
  steps made on the run's branch, and puts back exactly the paths it touched.
  If HEAD holds anything else by then (a step switched branches, merged in
  existing commits, or a commit appeared that the run didn't create), it doesn't
  reset at all: it reports what it found and leaves the branch and working tree
  for you, `.nestled/` and the ledger included: it doesn't restore or rewrite
  them. If a step left HEAD on another branch, `apply` stops at that step (and
  at that verification command), records nothing, and leaves that branch's files
  and ledger alone, even when verification passed. Only this project's
  `.nestled/` (and the repository root's) count as bookkeeping. Another
  project's uncommitted `.nestled/` in the same repository is uncommitted work
  like any other, so a run needs `--allow-dirty` and leaves it alone.
- **A rollback leaves the ledger exactly as it was (0.7.0).** When a run is rolled
  back (failed verification, a failed stack install, ...),
  `.nestled/upgrade-log.yaml` and `.nestled/stack.yaml` go back byte for byte to
  how they were before the run: no outcome, `baselineRelease`,
  `lastReviewedCommit` or `stack:` record from it survives. Before 0.7.0 the
  baseline could still move past a release whose stack sync had just been rolled
  back.
- **It never overwrites an outcome already in the ledger.** An outcome you
  recorded in `.nestled/upgrade-log.yaml`, terminal or not, stays exactly as you
  wrote it. `apply` records an outcome (`applied`, `superseded`, `needs-review`,
  `not-applicable`) only for a note that has none yet, checked against the
  ledger as it is on disk when it writes, so outcomes a verification step merged
  in are kept. A note you've given a
  non-terminal status (such as `in-progress` or `pending-release`) is still
  applied when it's pending, but `apply` never marks it terminal. Set its
  outcome yourself, or the baseline stays below its release.
- **It never writes `blocked`.** If a note's patch doesn't apply cleanly, a
  package bump fails, or the note touches a forked area, the run stops there and
  the note is reported as *needing adaptation*, with a non-zero exit. It stays
  pending in the ledger and is offered again on the next run. Adapt it by intent,
  then record the outcome yourself: `adapted`, `skipped`, `superseded`,
  `not-applicable`, or `blocked` if it really can't go in. A note you've recorded
  as `blocked` is never re-attempted.
- **It keeps what applied cleanly (0.6.0).** When a run stops at a note needing
  adaptation, the notes before it stay committed, the stack sync for the release
  the baseline ends on still runs, and both are verified and recorded. Nothing of
  the stopped note is left in the working tree: every path it touched goes back
  to how the last kept commit has it. If that can't be done completely (a step
  committed, or left other changes behind), or verification fails, the whole run
  is rolled back as before. No PR is opened for a run that stopped.
- **It advances the baseline as far as it can.** On every run that gets past the
  up-front refusals above and is not rolled back, including one that stops at a
  note needing adaptation, the baseline moves past each release whose notes all have a
  terminal outcome (`applied`, `adapted`, `skipped`, `superseded`,
  `not-applicable`), and stops at the first release that still has unfinished
  work. When everything up to the channel pointer is terminal, `apply` makes no
  commits and only updates the ledger; commit that change on your branch.

```bash
npx @nestledjs/upgrades apply --project .     # record-then-advance, on your branch
nestled-update apply --branch --pr            # unattended: upgrade branch + PR
```

## Stack alignment (0.5.0)

Every app cloned from the template should run the same versions of the same
libraries. Each feed release carries the **stack** it was tested with, a map of
package names to exact versions copied from the template's
`.nestled-updates/stack.yaml`:

```yaml
releases:
  - id: "2027.01.0"
    stack:
      react: 19.3.0
      react-dom: 19.3.0
      mjml: 5.1.0
```

After applying pending notes, `apply` runs a **stack sync** with the stack of the
release the project's baseline ends on: the newest release it applied, or, when
nothing was pending, the release it was already on.

- **Align-if-present.** In the root `package.json` and in every `package.json`
  under `apps/`, `libs/`, `packages/` and `tools/`, at any depth (0.7.0; before,
  only one level down), every `dependencies`, `devDependencies` and
  `peerDependencies` entry naming a stack package is set to the stack's exact
  version. These are the manifests the template's `check-stack` checks, found the
  same way: `node_modules`, `dist`, `build`, `coverage`, `tmp`, `.nx`, `.cache`
  and hidden directories are skipped. A package the project doesn't declare is
  never added. A library published from the project (not `private`, with a
  `publishConfig`) keeps the ranges in its `dependencies` and
  `peerDependencies`; only its `devDependencies` are aligned. Expo-managed
  packages are never aligned.
- **Never down, then up again (0.7.0).** When the run stops short of the
  channel's newest release (a note needing adaptation or review), a package the
  project already has above the release's version is not moved down if a later
  release on the channel raises it: it stays at the project's version (at most
  the later release's), the output says so, and `.nestled/stack.yaml` records
  that version so `check-stack` agrees.
- **Overrides (0.6.0).** A root override of a stack package that holds an exact
  version is set to the stack version too: `pnpm.overrides`, `overrides` and
  `resolutions` in the root `package.json`, and `overrides:` in
  `pnpm-workspace.yaml`. Otherwise the override would keep every install on the
  old version. An override is never added. Overrides with a selector key
  (`foo>react`, `react@<19`), or a value that isn't an exact version (a range,
  an `npm:` alias, a `$` reference, a nested object), are left alone and listed
  in the output. So is an override of a package with any exception, since an
  override applies to the whole install.
- **Left alone:** `workspace:`, `link:` and `file:` specifiers (and other
  non-registry ones: `catalog:`, `npm:` aliases, git and URL sources), and
  anything covered by an exception.
- **Only when something changed:** the install runs (`pnpm install
  --no-frozen-lockfile`, so it also works under `CI=true`), updating the
  lockfile, and the change is committed as `Sync Nestled stack to release <id>`
  on the current branch, and the same verification as a package-release note
  runs. A failed install or verification rolls the whole run back, like any
  other step. The release the project is aligned with is recorded in
  `.nestled/upgrade-log.yaml`, with what changed (0.7.0: also when nothing did,
  with `changed: []`, whenever the record named another release):

  ```yaml
  stack:
    release: "2027.01.0"
    syncedAt: "2027-01-05T10:00:00.000Z"
    changed:
      - react@^19.0.0→19.3.0
  ```

- **`.nestled/stack.yaml` (0.6.0).** Once the project is aligned, whether this
  run synced it or it already was, `apply` writes that release's stack to
  `.nestled/stack.yaml`, in the same format as the template's
  `.nestled-updates/stack.yaml` (`schemaVersion: 1` and a `packages` map). The
  template's `check-stack` reads it to hold the project to the stack. Since
  0.7.0 it is written before verification runs, so a verification that runs
  `check-stack` checks against the release being applied; a rollback puts the
  previous file back. Like the ledger it is left uncommitted: commit the two
  together.
- When the project is already aligned, nothing is installed, verified or
  committed. When nothing was pending and the tree is dirty (without
  `--allow-dirty`), HEAD is detached, or a git operation is in progress, `apply`
  reports the changes it would make instead of failing.
- A release with no `stack` (every release published before 0.5.0) means no
  stack sync.

### Exceptions

A project that must keep a package at another version records it in
`.nestled/upgrade-log.yaml`, with the reason:

```yaml
stackExceptions:
  react:
    version: 19.1.0          # what this project keeps
    paths: [apps/mobile]     # optional; omit for the whole project
    reason: Expo SDK 54 pins React 19.1 until the Expo 58 upgrade.
```

With `paths`, the exception covers only `package.json` files at or under those
directories; a path may end in `/` or `/**` (`apps/mobile/**` means the folder
`apps/mobile`). A missing, null or empty `paths:` means the whole project.
`apply` never writes `stackExceptions`.

### Drift

`nestled-update stack` (and the end of `nestled-update status`) compares every
declared stack package with the stack of the newest release on the project's
channel: the declared specifier, and the version resolved in `pnpm-lock.yaml`
(or `package-lock.json`). It lists each entry that differs and the active
exceptions; an excepted entry is compared with the exception's `version`. Root
overrides are compared the way `apply` aligns them (0.7.0): a bare-name
`pnpm.overrides`, `overrides`, `resolutions` or `pnpm-workspace.yaml` override of a
stack package holding an exact version that differs is listed too. It changes
nothing.

## Commit trailers (0.7.0)

A project whose commit hooks or CI require a trailer on every commit can list
them in `.nestled/config.yaml`; `apply` appends them to each commit it makes:

```yaml
commitTrailers:
  - "Refs: UPGRADE-1"
```

## CLI

```bash
nestled-update init      # establish this clone's baseline + channel
nestled-update check     # show pending upgrades (no changes)
nestled-update status    # show channel, baseline, applied history, stack drift
nestled-update stack     # show drift from the Nestled stack (no changes)
nestled-update apply     # apply pending upgrades, then align the stack, on the current branch
```

## How it reads the feed

The feed lives in the public `nestled-template` repo under `.nestled-upgrades/`
(`manifest.yaml` + `patches/*.diff`). `nestled-update` adds the template as an
upstream remote, `git fetch`es the feed ref, and reads the manifest + patches
via `git show` — no working checkout of the template. For local development/
testing, `--manifest <file>` reads a manifest off disk instead.

Configure the feed once at init:

```bash
nestled-update init --remote <template-git-url> --ref develop --channel stable
```

## Status

- **Phase 1** — manifest schema, baseline stamp, channel-aware pending, and
  `init` / `check` / `status`.
- **Phase 2** — real `apply`: git-fetch feed transport, optional upgrade branch (`--branch`), 3-way
  patch application, `package-release` version bumps, verification gating with
  clean rollback on failure, baseline advancement, and optional `--pr`. A note's
  `actionlint` verification is skipped, with a warning, when `actionlint` isn't
  installed.

Still to come (producer side, in the private repo): the `publish` /
`promote-release` / `baseline-fleet` commands that write releases into the
template feed and move channel pointers.
