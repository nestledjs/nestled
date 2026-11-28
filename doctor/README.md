# @nestledjs/doctor

Nestled's enforcement checks — the doctor and its verifiers — shipped as a package so every repo
runs provably identical rules.

Previously these were ~7,400 lines copied verbatim into every repo. A copy can be edited, and an
edited check reports clean while enforcing less; drift was only discoverable by hashing files
against the template. As a package, the version a repo runs is a line in its lockfile.

## Commands

| bin                              | replaces                                |
| -------------------------------- | --------------------------------------- |
| `nestled-doctor`                 | `tsx scripts/doctor.ts`                 |
| `nestled-verify-selects`         | `node tools/verify-selects.mjs`         |
| `nestled-verify-select-coverage` | `node tools/verify-select-coverage.mjs` |
| `nestled-verify-fragments`       | `tsx tools/verify-fragment-coverage.ts` |
| `nestled-verify-prisma-client`   | `tsx scripts/verify-prisma-client.ts`   |

All read the repo they are run in, from `process.cwd()`. Nothing about a repo is compiled in.

## What stays in the repo

The declarations, not the rules:

- `.nestled-updates/security/*.json` — guard baseline, public operations, permission exemptions,
  generated-crud posture
- `.nestled-updates/sdk-contract-*.json` — SDK contract baseline and exceptions
- `.nestled-updates/doctor.config.json` — repo layout, e.g. `selectFileSuffixes`,
  `permissionCatalogs` (where the repo declares its permissions, and the shape of an entry)

A repo declares **where to look** and **what it has been let off**. It does not get to change
**what the rules are** — that is the point of packaging them.

## Review declarations and guard updates

Doctor discovers tracked and untracked source using Git's ignore rules, including nested
`.gitignore` files. Tracked files remain checked even if a later rule ignores them. Source archives
without Git metadata use filesystem discovery with dependency/build directories excluded.

`resolver-scope` examines caller arguments used in data-access filters, not select/output field
names. Injection of `@CtxUser()` alone, or use solely as an audit actor, does not establish caller
scoping. An intentional cross-account query can declare its reviewed authorization in
`.nestled-updates/security/resolver-scope-exemptions.json`:

```json
{
  "libs/api/custom/src/lib/admin/admin.resolver.ts": {
    "listAccounts": "RequirePlatformPermission('platform.accounts.read') authorizes this cross-account query."
  }
}
```

Every exemption requires a non-empty reason; stale exemptions are reported. This is a static
heuristic, not proof that a service enforces authorization. Boolean permission probes that widen
row scope are not operation-level gates; assertions and predicates that reject access still need
a declarative access policy.

Audit coverage follows reachable local and typed sibling-service methods with cycle protection.
Strings and comments do not count. To recognize a durable event table without `audit` in its name,
add Prisma delegate names to `.nestled-updates/doctor.config.json` alongside the select suffixes:

```json
{
  "selectFileSuffixes": [".select.ts", ".projection.ts"],
  "auditModels": ["deletionRequest"]
}
```

Only `create`, `createMany`, and `createManyAndReturn` on declared delegates count as writes. For
structured audit logs or another deliberately different mechanism, use the existing per-mutation
`.nestled-updates/security/audit-exemptions.json` and explain the durable destination and retention.
Fragment verification uses exactly the configured `selectFileSuffixes`, as the select verifiers do.

Every handwritten API operation must appear in the committed guard baseline, including public
operations. After reviewing a specific operation's guards, update only its entry:

```sh
pnpm exec nestled-doctor --update-guard-baseline \
  --guard-operation 'libs/api/custom/src/lib/admin/admin.resolver.ts::listAccounts'
```

Repeat `--guard-operation` to select more entries. Selecting a removed operation deletes only that
entry. Unknown selections fail without writing the baseline. Omitting all selections retains the
full baseline refresh for initial adoption; review the whole diff before committing it.

## Dev and CI service containers

Doctor reads the dev compose files — `.dev/docker-compose*.yml` / `.dev/compose*.yml`, plus the
root `compose.yaml` / `docker-compose.yml` files a bare `docker compose up` loads and their
`.override` / `.dev` / `.local` variants — and the `services:` and image pre-pull steps of
`.github/workflows/*.yml`. Every service and every profile is checked; aliases and `<<` merge keys
are followed, and `${VAR:-default}` resolves to its default.

| check                    | severity | rule                                                                                                                                                                                                                                                                                                  |
| ------------------------ | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dev-service-ports`      | error    | Every published port binds loopback: `127.0.0.1` (any `127.x`), `[::1]` or `localhost`, in short syntax or as long-syntax `host_ip`. A bare `5432:5432` or `5432`, `0.0.0.0`, `::` and `network_mode: host` fail. `expose:` is not publishing and is ignored.                                         |
| `service-image-pins`     | error    | Every Postgres image (`postgres`, `pgvector/pgvector`, `postgis/postgis`, `timescale/timescaledb`, …) and Redis image (`redis`, `valkey/valkey`, `redis/redis-stack`, …) names its major. No tag, `latest`, and floating tags such as `alpine` fail. pgvector and TimescaleDB tags must carry `pgNN`. |
| `service-image-versions` | error    | Dev compose and CI run the same Postgres major and the same Redis major. Once production is recorded, every pin must match it instead.                                                                                                                                                                |
| `service-image-versions` | warning  | Production's version is not recorded.                                                                                                                                                                                                                                                                 |

Record what production runs in `.nestled-updates/doctor.config.json`:

```json
{
  "selectFileSuffixes": [".select.ts"],
  "production": { "postgres": 16, "redis": "7.2" }
}
```

Read Postgres from `SHOW server_version` and Redis from `redis_version` in `INFO server` on the
production instance. Postgres is compared by major. Redis is compared by major, and also by minor
when one is recorded: with `"redis": "7.2"`, `redis:7.4` and `redis:7` (which floats across 7.x)
both fail. Write Redis as a string, since the JSON number `7.10` reads as `7.1`. Unknown keys and
unreadable values are rejected, not ignored.
