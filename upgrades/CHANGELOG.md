# Changelog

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
