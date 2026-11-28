import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  analyzeDevServices,
  DEV_SERVICE_PORTS_CHECK,
  discoverDevServiceSources,
  readProductionVersions,
  SERVICE_IMAGE_PINS_CHECK,
  SERVICE_IMAGE_VERSIONS_CHECK,
  type DevServiceFinding,
  type ProductionVersions,
} from './doctor-dev-services'

const fixture = (name: string) => join(__dirname, 'fixtures/dev-services', name)

const analyzeFixture = (name: string, production?: ProductionVersions): DevServiceFinding[] =>
  analyzeDevServices({ ...discoverDevServiceSources(fixture(name)), production })

const errors = (findings: DevServiceFinding[], check: string) =>
  findings.filter((finding) => finding.severity === 'error' && finding.check === check)

const compose = (source: string) => ({ path: '.dev/docker-compose.yml', source })
const workflow = (source: string) => ({ path: '.github/workflows/ci.yml', source })
const analyzeCompose = (source: string, production?: ProductionVersions) =>
  analyzeDevServices({ compose: [compose(source)], workflows: [], production })

const recorded: ProductionVersions = { postgres: { major: 16 }, redis: { major: 7, minor: 2 } }

describe('discoverDevServiceSources', () => {
  it('reads .dev compose files, including overrides, and CI workflows', () => {
    const sources = discoverDevServiceSources(fixture('loopback'))
    expect(sources.compose.map((file) => file.path)).toEqual([
      '.dev/docker-compose.override.yml',
      '.dev/docker-compose.yml',
    ])
    expect(sources.workflows.map((file) => file.path)).toEqual(['.github/workflows/ci.yml'])
  })

  it('reads the compose files a bare `docker compose up` loads at the root, but not production ones', () => {
    const root = mkdtempSync(join(tmpdir(), 'doctor-dev-services-root-'))
    try {
      for (const name of [
        'docker-compose.yml',
        'compose.override.yaml',
        'docker-compose.dev.yml',
        'docker-compose.prod.yml',
      ]) {
        writeFileSync(join(root, name), 'services: {}\n')
      }
      expect(discoverDevServiceSources(root).compose.map((file) => file.path)).toEqual([
        'compose.override.yaml',
        'docker-compose.dev.yml',
        'docker-compose.yml',
      ])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('a repository with no compose file', () => {
  it('has no findings at all', () => {
    expect(discoverDevServiceSources(fixture('no-compose'))).toEqual({ compose: [], workflows: [] })
    expect(analyzeFixture('no-compose')).toEqual([])
    expect(analyzeFixture('no-compose', recorded)).toEqual([])
  })
})

describe('published dev ports bind loopback', () => {
  it('accepts 127.0.0.1, [::1] and localhost in short and long syntax, across profiles, and ignores expose', () => {
    expect(errors(analyzeFixture('loopback'), DEV_SERVICE_PORTS_CHECK)).toEqual([])
  })

  it('reports every form of publishing beyond loopback, with its line', () => {
    const found = errors(analyzeFixture('exposed'), DEV_SERVICE_PORTS_CHECK).map(({ line, message }) => ({
      line,
      service: /^Service "([^"]+)"/.exec(message)?.[1],
    }))
    expect(found).toEqual([
      { line: 12, service: 'bare-pair' },
      { line: 16, service: 'bare-target' },
      { line: 20, service: 'bare-number' },
      { line: 24, service: 'all-ipv4' },
      { line: 28, service: 'all-ipv6-bracketed' },
      { line: 32, service: 'all-ipv6-long' },
      { line: 38, service: 'long-no-host-ip' },
      { line: 43, service: 'long-all-ipv4' },
      { line: 48, service: 'lan-address' },
      { line: 52, service: 'address-from-variable' },
      { line: 58, service: 'in-a-profile' },
      // Merged in through `<<: *exposed`; the line is where the anchor defines it.
      { line: 6, service: 'merged-in' },
      { line: 64, service: 'host-network' },
    ])
  })

  it('says what to change', () => {
    const messages = errors(analyzeFixture('exposed'), DEV_SERVICE_PORTS_CHECK).map((finding) => finding.message)
    expect(messages[0]).toBe(
      `Service "bare-pair" port '5432:5432' publishes on every network interface. ` +
        `Bind it to loopback so the service is reachable only from this machine: '127.0.0.1:5432:5432'.`,
    )
    expect(messages[1]).toContain(`'127.0.0.1:5432:5432'`)
    expect(messages[3]).toContain('binds 0.0.0.0, which is every network interface')
    expect(messages[4]).toContain('binds [::], which is every network interface')
    expect(messages[5]).toContain('binds ::, which is every network interface. ')
    expect(messages[5]).toContain('set host_ip: 127.0.0.1')
    expect(messages[6]).toContain('has no host_ip')
  })

  it.each([
    ['::1:6001:6001', false],
    ['[::1]:6001:6001', false],
    ['127.0.0.2:6001:6001', false],
    ['127.0.0.1::6001', false],
    ['127.0.0.1:6000-6005:6000-6005', false],
    ['${BIND:-127.0.0.1}:6001:6001', false],
    ['${BIND:-0.0.0.0}:6001:6001', true],
    ['6000-6005:6000-6005', true],
    ['${HOST_PORT:-6001}:6001', true],
    ['[::]:6001:6001/udp', true],
  ])('short syntax %s is reported: %s', (spec, reported) => {
    const findings = analyzeCompose(`services:\n  app:\n    image: example\n    ports:\n      - '${spec}'\n`)
    expect(errors(findings, DEV_SERVICE_PORTS_CHECK)).toHaveLength(reported ? 1 : 0)
  })

  it('keeps the variable when suggesting the loopback form of a bare pair', () => {
    const [finding] = analyzeCompose(`services:\n  app:\n    ports:\n      - '\${PORT:-5432}:5432'\n`)
    expect(finding.message).toContain(`'127.0.0.1:\${PORT:-5432}:5432'`)
  })

  it('reports an unparseable compose file rather than skipping it', () => {
    const [finding] = analyzeCompose('services:\n  app: [\n')
    expect(finding).toMatchObject({ severity: 'error', check: DEV_SERVICE_PORTS_CHECK })
    expect(finding.message).toMatch(/^Could not parse \.dev\/docker-compose\.yml as YAML/)
  })
})

describe('Postgres and Redis images are pinned to a major', () => {
  it('reports a missing tag, latest and a floating tag, in compose, CI services and pre-pull steps', () => {
    const found = errors(analyzeFixture('unpinned'), SERVICE_IMAGE_PINS_CHECK).map(
      ({ file, line }) => `${file}:${line}`,
    )
    expect(found).toEqual([
      '.dev/docker-compose.yml:3',
      '.dev/docker-compose.yml:7',
      '.dev/docker-compose.yml:11',
      '.github/workflows/ci.yml:8',
      '.github/workflows/ci.yml:10',
      '.github/workflows/ci.yml:12',
    ])
  })

  it('names the pin to use, from production when recorded', () => {
    const messages = errors(analyzeFixture('unpinned', recorded), SERVICE_IMAGE_PINS_CHECK).map(
      (finding) => finding.message,
    )
    expect(messages).toEqual([
      'service "postgres": postgres has no tag, so it pulls latest. Pin the Postgres major: postgres:16.',
      'service "vector": pgvector/pgvector:0.8.0\'s tag "0.8.0" names no Postgres major, so it moves to each new major as it ships. Pin it: pgvector/pgvector:pg16.',
      'service "redis": redis:alpine\'s tag "alpine" names no Redis major, so it moves to each new major as it ships. Pin it: redis:7.2-alpine.',
      'job "test" service "postgres": postgres:latest uses latest, which moves to each new major as it ships. Pin the Postgres major: postgres:16.',
      'job "test" service "cache": valkey/valkey has no tag, so it pulls latest. Pin the Redis major: valkey/valkey:7.2.',
      'job "test" pre-pull step: redis has no tag, so it pulls latest. Pin the Redis major: redis:7.2.',
    ])
  })

  it.each([
    ['postgres:16', 16],
    ['postgres:16.4-bookworm', 16],
    ['mirror.gcr.io/library/postgres:18', 18],
    ['localhost:5000/postgres:15-alpine', 15],
    ['pgvector/pgvector:pg17', 17],
    ['pgvector/pgvector:0.8.0-pg16-trixie', 16],
    ['postgis/postgis:16-3.4', 16],
    ['timescale/timescaledb:2.14.2-pg15', 15],
    ['postgres:16@sha256:abc123', 16],
    ['postgres:${PG_MAJOR:-14}', 14],
  ])('reads the Postgres major from %s', (image, major) => {
    const findings = analyzeCompose(`services:\n  db:\n    image: ${image}\n`, { postgres: { major } })
    expect(findings).toEqual([])
  })

  it.each([
    ['postgres@sha256:abc123', 'a digest alone does not say which major it is'],
    ['postgres:${PG_TAG}', 'takes its tag from a variable with no default'],
    ['postgres:alpine', 'names no Postgres major'],
    ['timescale/timescaledb:latest', 'uses latest'],
  ])('reports %s', (image, reason) => {
    const [finding] = errors(analyzeCompose(`services:\n  db:\n    image: '${image}'\n`), SERVICE_IMAGE_PINS_CHECK)
    expect(finding.message).toContain(reason)
  })

  it('reports a CI image set by an expression, which cannot be checked', () => {
    const findings = analyzeDevServices({
      compose: [],
      workflows: [workflow('jobs:\n  t:\n    services:\n      db:\n        image: postgres:${{ matrix.pg }}\n')],
    })
    expect(errors(findings, SERVICE_IMAGE_PINS_CHECK)[0].message).toContain('is set by an expression')
  })

  it('ignores images that are not Postgres or Redis, and words in scripts that are not images', () => {
    expect(
      analyzeDevServices({
        compose: [compose('services:\n  mail:\n    image: mailhog/mailhog\n    ports: ["127.0.0.1:1025:1025"]\n')],
        workflows: [
          workflow(
            'jobs:\n  t:\n    steps:\n      - run: docker exec redis redis-cli ping && docker pull node:22 && echo postgres\n',
          ),
        ],
      }),
    ).toEqual([])
  })
})

describe('local and CI run the same major', () => {
  it('reports a CI service or pre-pull image whose major differs from the compose one', () => {
    const found = errors(analyzeFixture('mismatch'), SERVICE_IMAGE_VERSIONS_CHECK).map(({ line, message }) => ({
      line,
      message,
    }))
    expect(found).toEqual([
      {
        line: 8,
        message:
          'job "e2e" service "postgres" runs Postgres 17 (mirror.gcr.io/library/postgres:17), but service "postgres" ' +
          '(.dev/docker-compose.yml:3) runs 16. Local and CI must run the same major — the one production runs.',
      },
      { line: 15, message: expect.stringContaining('job "schema" pre-pull step runs Postgres 15 (postgres:15)') },
      { line: 10, message: expect.stringContaining('runs Redis 8 (mirror.gcr.io/library/redis:8-alpine)') },
    ])
  })

  it('compares Redis by major only when production is not recorded', () => {
    const findings = analyzeDevServices({
      compose: [compose('services:\n  redis:\n    image: redis:7.2-alpine\n')],
      workflows: [workflow('jobs:\n  t:\n    services:\n      redis:\n        image: redis:7-alpine\n')],
    })
    expect(errors(findings, SERVICE_IMAGE_VERSIONS_CHECK)).toEqual([])
  })

  it('passes when local and CI agree', () => {
    expect(analyzeFixture('loopback').filter((finding) => finding.severity === 'error')).toEqual([])
  })
})

describe('pins match recorded production versions', () => {
  it('passes, with no advisory, when every pin matches production', () => {
    expect(analyzeFixture('loopback', recorded)).toEqual([])
  })

  it('advises recording production versions, as a warning, when none are recorded', () => {
    const advisories = analyzeFixture('loopback').filter((finding) => finding.severity === 'warning')
    expect(advisories).toEqual([
      expect.objectContaining({
        check: SERVICE_IMAGE_VERSIONS_CHECK,
        file: '.nestled-updates/doctor.config.json',
        message: expect.stringContaining('"production": { "postgres": <major> }'),
      }),
      expect.objectContaining({ message: expect.stringContaining('"production": { "redis": "<major>.<minor>" }') }),
    ])
  })

  it('advises only for the engine that is not recorded', () => {
    const findings = analyzeFixture('loopback', { postgres: { major: 16 } })
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toContain("Production's Redis version is not recorded")
  })

  it('reports every pin whose Postgres major differs, once each, instead of the local-vs-CI comparison', () => {
    const found = errors(
      analyzeFixture('loopback', { ...recorded, postgres: { major: 17 } }),
      SERVICE_IMAGE_VERSIONS_CHECK,
    )
    expect(found.map(({ file, line }) => `${file}:${line}`)).toEqual([
      '.dev/docker-compose.yml:11',
      '.dev/docker-compose.yml:18',
      '.github/workflows/ci.yml:8',
      '.github/workflows/ci.yml:19',
    ])
    expect(found[0].message).toBe(
      'service "postgres" runs Postgres 16 (postgres:16), but production runs Postgres 17. Pin 17 so local and CI match production.',
    )
  })

  it('compares Redis major.minor when production records the minor', () => {
    const findings = analyzeDevServices({
      compose: [
        compose('services:\n  a:\n    image: redis:7.2\n  b:\n    image: redis:7.4-alpine\n  c:\n    image: redis:7\n'),
      ],
      workflows: [],
      production: { redis: { major: 7, minor: 2 } },
    })
    expect(errors(findings, SERVICE_IMAGE_VERSIONS_CHECK).map((finding) => finding.message)).toEqual([
      'service "b" runs Redis 7.4 (redis:7.4-alpine), but production runs 7.2. Pin 7.2.',
      'service "c" pins Redis 7 (redis:7), which floats across 7.x, but production runs 7.2. Pin 7.2.',
    ])
  })

  it('compares Redis by major when production records only the major', () => {
    const findings = analyzeDevServices({
      compose: [compose('services:\n  a:\n    image: redis:7.4\n  b:\n    image: valkey/valkey:8\n')],
      workflows: [],
      production: { redis: { major: 7 } },
    })
    expect(errors(findings, SERVICE_IMAGE_VERSIONS_CHECK).map((finding) => finding.line)).toEqual([5])
  })
})

describe('readProductionVersions', () => {
  const roots: string[] = []
  afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })))
  const repo = (config?: unknown): string => {
    const root = mkdtempSync(join(tmpdir(), 'doctor-production-versions-'))
    roots.push(root)
    if (config !== undefined) {
      mkdirSync(join(root, '.nestled-updates'))
      const text = typeof config === 'string' ? config : JSON.stringify(config)
      writeFileSync(join(root, '.nestled-updates/doctor.config.json'), text)
    }
    return root
  }

  it('reads nothing, without complaint, when the file or the key is absent', () => {
    expect(readProductionVersions(repo())).toEqual({ versions: {} })
    expect(readProductionVersions(repo({ selectFileSuffixes: ['.select.ts'] }))).toEqual({ versions: {} })
  })

  it('reads a Postgres major and a Redis major.minor, from numbers or strings', () => {
    expect(readProductionVersions(repo({ production: { postgres: 16, redis: '7.2' } }))).toEqual({
      versions: { postgres: { major: 16 }, redis: { major: 7, minor: 2 } },
    })
    expect(readProductionVersions(repo({ production: { postgres: '16.4', redis: 7 } }))).toEqual({
      versions: { postgres: { major: 16, minor: 4 }, redis: { major: 7 } },
    })
    expect(readProductionVersions(repo({ production: { redis: '7.2.4' } })).versions.redis).toEqual({
      major: 7,
      minor: 2,
    })
  })

  it.each([
    [{ production: [] }, 'must be an object'],
    [{ production: { postgress: 16 } }, 'unknown key "postgress"'],
    [{ production: { postgres: 'latest' } }, 'postgres must be a version such as 16, not "latest"'],
    [{ production: { redis: null } }, 'redis must be a version such as "7.2", not null'],
    ['{ not json', 'is not valid JSON'],
  ])('rejects %j', (config, problem) => {
    expect(readProductionVersions(repo(config)).invalid).toContain(problem)
  })

  it('keeps the valid half of a partly invalid declaration', () => {
    const reading = readProductionVersions(repo({ production: { postgres: 16, redis: 'seven' } }))
    expect(reading.versions).toEqual({ postgres: { major: 16 } })
    expect(reading.invalid).toContain('redis must be a version')
  })
})
