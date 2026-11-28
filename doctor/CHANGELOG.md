## Unreleased

- Check dev and CI service containers. `dev-service-ports` fails a dev compose port published beyond
  loopback (a bare `5432:5432` or `5432`, `0.0.0.0`, `::`, a long-syntax port without `host_ip`, or
  `network_mode: host`). `service-image-pins` fails a Postgres or Redis image in dev compose, CI
  `services:` or a CI pre-pull step that names no major (`latest`, no tag, `alpine`).
  `service-image-versions` fails when local and CI run different majors.
- Record production versions as `"production": { "postgres": 16, "redis": "7.2" }` in
  `.nestled-updates/doctor.config.json`. Every pin must then match production (Redis by major.minor
  when the minor is recorded). Doctor warns when production is not recorded.
- Workflow images resolve `${{ matrix.X }}` and `${{ env.X }}` from literal values in the same
  workflow; job `container:` images and `docker run`/`create` lines are checked too. An image that
  does not resolve, in a workflow or as a compose `${VAR}` with no default, fails as unresolved.
- A Redis production version written as a JSON number with a decimal point is rejected; write
  `"8.2"`. Valkey images are reported as a warning instead of being compared with Redis.
- YAML whose aliases and `<<` merges expand past 10,000 nodes is refused instead of hanging doctor.
- New dependency: `yaml`.

## 0.7.0

- Accept TypeScript 6: the `typescript` dependency widens from `^5.9.0` to `^5.9.0 || ^6.0.0`. The
  TypeScript-API checks are unchanged and pass their suite on TypeScript 6.0.3.
- Built with Nx 24, TypeScript 6.0.3 and ESLint 10.

## 0.6.5

- Resolve a key assigned more than once in `.env` to its last assignment, as docker compose does, instead of the first.
- Accept an `export ` prefix, treat `KEY= # comment` as empty, and drop a comment after a closing quote.

## 0.6.4

- Model RequirePlatformPermissionUnderClassGuard as policy enforcement only, including composed wrappers.
- Preserve class authentication and access declarations without crediting an extra authentication guard; report a missing authenticating guard when only AccessPolicyGuard remains.

## 0.6.3

- Analyze caller-input filters, identity use, permission gates, API prefixes, and emulation entry points as TypeScript syntax.
- Require audit identifier evidence, follow reachable helpers without a fixed depth limit, and support declared durable audit models.
- Respect Git ignores and configured fragment-select suffixes.
- Fail on missing guard-baseline operations and support operation-scoped baseline updates.
- Document reasoned resolver-scope and structured-audit declarations.
