import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { isAlias, isMap, isScalar, isSeq, LineCounter, parseDocument, Scalar, type Document, type Node } from 'yaml'
import { createFileDiscovery } from './doctor-file-discovery'

/**
 * The local and CI service containers — Postgres, Redis and friends — checked for two kinds of drift.
 *
 * Exposure: a dev database published on every network interface is reachable by anything that can
 * reach the machine, with the throwaway credentials the dev compose file ships. Every published port
 * of every dev service, in every profile, must bind loopback.
 *
 * Version: an image that floats (`postgres`, `redis:alpine`, `latest`) moves to a new major on its
 * own, and a local or CI database on a different major from production tests behaviour production
 * does not have. Every Postgres and Redis image must name its major, local must match CI, and once
 * a repo records what production runs, every pin must match that.
 */

export const DEV_SERVICE_PORTS_CHECK = 'dev-service-ports'
export const SERVICE_IMAGE_PINS_CHECK = 'service-image-pins'
export const SERVICE_IMAGE_VERSIONS_CHECK = 'service-image-versions'

/** Production versions live in the repo's doctor config, beside the rest of its declarations. */
export const PRODUCTION_VERSIONS_PATH = '.nestled-updates/doctor.config.json'
export const PRODUCTION_VERSIONS_KEY = 'production'

export type ServiceSourceFile = { path: string; source: string }

export type DevServiceFinding = {
  severity: 'error' | 'warning'
  check: string
  message: string
  file?: string
  line?: number
}

export type Engine = 'postgres' | 'redis'

export type EngineVersion = { major: number; minor?: number }

/** What production runs. Postgres is compared by major; Redis by major, and by minor when recorded. */
export type ProductionVersions = Partial<Record<Engine, EngineVersion>>

export type ProductionVersionsReading = {
  versions: ProductionVersions
  /** Why the declaration was rejected. Absent when the file or key is absent, or valid. */
  invalid?: string
}

const ENGINE_LABEL: Record<Engine, string> = { postgres: 'Postgres', redis: 'Redis' }

// Image repository basenames (the last path segment, so registry mirrors resolve too).
const POSTGRES_IMAGES = new Set(['postgres', 'postgresql', 'pgvector', 'postgis', 'timescaledb', 'timescaledb-ha'])
const REDIS_IMAGES = new Set(['redis', 'redis-stack', 'redis-stack-server', 'valkey'])
// Images whose tags version an extension, so only a `pgNN` part names the Postgres major.
const EXTENSION_VERSIONED_IMAGES = new Set(['pgvector', 'timescaledb', 'timescaledb-ha'])

/** Compose files a repo uses for local development, at the paths compose itself reads them from. */
const DEV_COMPOSE_DIR = '.dev'
const DEV_COMPOSE_PATTERN = /^(?:docker-)?compose(?:[.-][\w.-]+)?\.ya?ml$/
// At the repository root only the files a bare `docker compose up` loads, plus explicit dev variants:
// a root compose file named for production is deployment config, not a dev service.
const ROOT_COMPOSE_PATTERN = /^(?:docker-)?compose(?:\.override|[.-]dev(?:elopment)?|[.-]local)?\.ya?ml$/
const WORKFLOW_DIR = '.github/workflows'
const WORKFLOW_PATTERN = /\.ya?ml$/

const fileName = (path: string): string => path.split('/').pop() ?? path

/** The dev compose files and CI workflows of the repository at `root`, honouring Git's ignore rules. */
export const discoverDevServiceSources = (
  root = process.cwd(),
): { compose: ServiceSourceFile[]; workflows: ServiceSourceFile[] } => {
  const walk = createFileDiscovery(root)
  const read = (path: string): ServiceSourceFile => ({ path, source: readFileSync(resolve(root, path), 'utf8') })
  const compose = [
    ...walk('.', (path) => ROOT_COMPOSE_PATTERN.test(fileName(path)), false),
    ...walk(DEV_COMPOSE_DIR, (path) => DEV_COMPOSE_PATTERN.test(fileName(path)), false),
  ].map(read)
  const workflows = walk(WORKFLOW_DIR, (path) => WORKFLOW_PATTERN.test(fileName(path)), false).map(read)
  return { compose, workflows }
}

const REDIS_DECIMAL_NUMBER = /"redis"\s*:\s*(-?\d+\.\d[\d.eE+-]*)/

const VERSION_PATTERN = /^(\d+)(?:\.(\d+))?(?:\.\d+)*$/

const parseRecordedVersion = (value: unknown): EngineVersion | undefined => {
  const text = typeof value === 'number' && Number.isFinite(value) ? String(value) : value
  if (typeof text !== 'string') return undefined
  const match = VERSION_PATTERN.exec(text.trim())
  if (!match || Number(match[1]) === 0) return undefined
  return { major: Number(match[1]), minor: match[2] === undefined ? undefined : Number(match[2]) }
}

/**
 * The production versions a repo records under `production` in its doctor config, e.g.
 * `"production": { "postgres": 16, "redis": "7.2" }`.
 *
 * A present declaration says what it means: an unknown key (a typo such as `postgress`) or an
 * unreadable value is rejected rather than ignored, because ignoring it would quietly turn a
 * recorded version back into "not recorded" and drop the check it asked for.
 */
export const readProductionVersions = (root = process.cwd()): ProductionVersionsReading => {
  const configPath = resolve(root, PRODUCTION_VERSIONS_PATH)
  if (!existsSync(configPath)) return { versions: {} }

  let parsed: unknown
  const text = readFileSync(configPath, 'utf8')
  try {
    parsed = JSON.parse(text)
  } catch {
    return { versions: {}, invalid: `${PRODUCTION_VERSIONS_PATH} is not valid JSON` }
  }
  const raw = (parsed as Record<string, unknown> | null)?.[PRODUCTION_VERSIONS_KEY]
  if (raw === undefined) return { versions: {} }

  const where = `${PRODUCTION_VERSIONS_PATH}: ${PRODUCTION_VERSIONS_KEY}`
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { versions: {}, invalid: `${where} must be an object such as { "postgres": 16, "redis": "7.2" }` }
  }

  const versions: ProductionVersions = {}
  const problems: string[] = []
  for (const [key, value] of Object.entries(raw)) {
    if (key !== 'postgres' && key !== 'redis') {
      problems.push(`unknown key "${key}" (expected "postgres" or "redis")`)
      continue
    }
    // JSON reads 8.0 as 8 and 7.10 as 7.1, so a Redis minor survives only as a string. The parsed value
    // cannot tell 8 from 8.0, so look at what was written.
    if (key === 'redis' && typeof value === 'number' && (!Number.isInteger(value) || REDIS_DECIMAL_NUMBER.test(text))) {
      problems.push(
        `redis ${
          text.match(REDIS_DECIMAL_NUMBER)?.[1] ?? value
        } is a JSON number, which loses its minor; write it as a string such as "8.2", or a whole number for the major only`,
      )
      continue
    }
    const version = parseRecordedVersion(value)
    if (version) versions[key] = version
    else
      problems.push(
        `${key} must be a version such as ${key === 'postgres' ? '16' : '"7.2"'}, not ${JSON.stringify(value)}`,
      )
  }
  return problems.length > 0 ? { versions, invalid: `${where}: ${problems.join('; ')}` } : { versions }
}

// ---------------------------------------------------------------------------------------------------
// YAML access with line numbers, following aliases and `<<` merge keys as compose does.

type Yaml = { doc: Document; lines: LineCounter; path: string }

/**
 * Nodes a document expands to once every alias and `<<` merge is followed, capped just past the limit.
 * Repeated merges compound (`<<: [*a, *a]` nested 25 deep is 2^25 nodes), and the traversal below
 * follows them as compose does, so an expansion this large is refused up front instead of hanging.
 */
export const MAX_YAML_EXPANSION = 10_000

const expandedSize = (doc: Document): number => {
  const sizes = new Map<unknown, number>()
  const size = (current: unknown): number => {
    const node = isAlias(current) ? current.resolve(doc) : current
    if (!isMap(node) && !isSeq(node)) return 1
    const known = sizes.get(node)
    if (known !== undefined) return known
    sizes.set(node, MAX_YAML_EXPANSION + 1) // an alias cycle counts as over the limit
    let total = 1
    for (const item of node.items as unknown[]) {
      if (isMap(node)) {
        const pair = item as { key: unknown; value: unknown }
        const sources = isMergeKey(pair.key) && isSeq(pair.value) ? pair.value.items : [pair.value]
        for (const source of sources) total += size(source)
      } else {
        total += size(item)
      }
      if (total > MAX_YAML_EXPANSION) break
    }
    sizes.set(node, Math.min(total, MAX_YAML_EXPANSION + 1))
    return sizes.get(node) as number
  }
  return size(doc.contents)
}

const parseYaml = (file: ServiceSourceFile): Yaml | string => {
  const lines = new LineCounter()
  const doc = parseDocument(file.source, { lineCounter: lines, merge: true, uniqueKeys: false })
  if (doc.errors.length > 0) return doc.errors[0].message.split('\n')[0]
  if (expandedSize(doc) > MAX_YAML_EXPANSION) {
    return `its aliases and << merge keys expand to more than ${MAX_YAML_EXPANSION} nodes. Repeated or deeply nested merges multiply; merge each anchor once`
  }
  return { doc, lines, path: file.path }
}

const deref = (yaml: Yaml, node: unknown): unknown => (isAlias(node) ? node.resolve(yaml.doc) : node)

const lineOf = (yaml: Yaml, node: unknown): number | undefined => {
  const range = (node as Node | undefined)?.range
  return range ? yaml.lines.linePos(range[0]).line : undefined
}

const isMergeKey = (key: unknown): boolean => isScalar(key) && (key.source === '<<' || key.value === '<<')

/** The value node at `key`, a direct key winning over one merged in through `<<`. */
const lookup = (yaml: Yaml, node: unknown, key: string): unknown => {
  const map = deref(yaml, node)
  if (!isMap(map)) return undefined
  const direct = map.items.find((pair) => isScalar(pair.key) && pair.key.value === key)
  if (direct) return deref(yaml, direct.value)
  for (const pair of map.items) {
    if (!isMergeKey(pair.key)) continue
    const sources = isSeq(pair.value) ? pair.value.items : [pair.value]
    for (const source of sources) {
      const found = lookup(yaml, source, key)
      if (found !== undefined) return found
    }
  }
  return undefined
}

/** Every key of a map, merged-in keys included, with its value node. */
const entries = (yaml: Yaml, node: unknown): [string, unknown][] => {
  const map = deref(yaml, node)
  if (!isMap(map)) return []
  const keys = new Set<string>()
  const collect = (current: unknown) => {
    const resolved = deref(yaml, current)
    if (!isMap(resolved)) return
    for (const pair of resolved.items) {
      if (isMergeKey(pair.key)) {
        for (const source of isSeq(pair.value) ? pair.value.items : [pair.value]) collect(source)
      } else if (isScalar(pair.key)) {
        keys.add(String(pair.key.value))
      }
    }
  }
  collect(map)
  return [...keys].map((key) => [key, lookup(yaml, map, key)])
}

const scalarText = (yaml: Yaml, node: unknown): string | undefined => {
  const resolved = deref(yaml, node)
  if (!isScalar(resolved) || resolved.value === null || resolved.value === undefined) return undefined
  return String(resolved.value)
}

// ---------------------------------------------------------------------------------------------------
// Compose variable interpolation: `${VAR:-default}` and `${VAR-default}` take their default (what a
// fresh clone without that variable set runs); a variable with no default is unresolved.

const UNRESOLVED = '<unset>'

const interpolate = (value: string): string =>
  value.replace(
    /\$\$|\$\{[A-Za-z_]\w*(?:(:?-)([^}]*)|:?[?+][^}]*)?\}|\$[A-Za-z_]\w*/g,
    (match: string, operator?: string, fallback?: string) => {
      if (match === '$$') return '$'
      return operator ? fallback ?? '' : UNRESOLVED
    },
  )

// ---------------------------------------------------------------------------------------------------
// 1. Published ports bind loopback.

const isLoopback = (host: string): boolean => {
  const address = host.replace(/^\[|\]$/g, '').toLowerCase()
  return address === 'localhost' || address === '::1' || /^127(?:\.\d{1,3}){3}$/.test(address)
}

const isWildcard = (host: string): boolean => {
  const address = host.replace(/^\[|\]$/g, '')
  return address === '0.0.0.0' || address === '::' || address === '*'
}

type ShortPort = { host?: string; published?: string; target: string }

/** `[HOST:][PUBLISHED:]TARGET[/PROTOCOL]`, where HOST may be a bracketed or bare IPv6 address. */
const parseShortPort = (spec: string): ShortPort => {
  const value = spec.trim().replace(/\/[a-z]+$/i, '')
  if (value.startsWith('[')) {
    const end = value.indexOf(']')
    const rest = value
      .slice(end + 1)
      .replace(/^:/, '')
      .split(':')
    return {
      host: value.slice(0, end + 1),
      published: rest.length > 1 ? rest[0] : undefined,
      target: rest.at(-1) ?? '',
    }
  }
  const parts = value.split(':')
  if (parts.length === 1) return { target: parts[0] }
  if (parts.length === 2) return { published: parts[0], target: parts[1] }
  return { host: parts.slice(0, -2).join(':'), published: parts.at(-2), target: parts.at(-1) ?? '' }
}

const FIX = 'Bind it to loopback so the service is reachable only from this machine'

const hostProblem = (host: string | undefined): string | undefined => {
  if (host === undefined || host === '') return 'publishes on every network interface'
  if (host.includes(UNRESOLVED)) return 'takes its bind address from a variable with no default'
  if (isWildcard(host)) return `binds ${host}, which is every network interface`
  if (!isLoopback(host)) return `binds ${host}, which is not a loopback address`
  return undefined
}

const shortPortFinding = (raw: string): string | undefined => {
  const port = parseShortPort(interpolate(raw))
  const problem = hostProblem(port.host)
  if (!problem) return undefined
  const published = port.published && !port.published.includes(UNRESOLVED) ? port.published : port.target
  const suggestion =
    port.host === undefined && port.published !== undefined
      ? `'127.0.0.1:${raw.trim()}'`
      : `'127.0.0.1:${published || port.target}:${port.target}'`
  const randomPort = port.published === undefined ? ' on a random host port' : ''
  return `port '${raw.trim()}' ${problem}${randomPort}. ${FIX}: ${suggestion}.`
}

const longPortFinding = (yaml: Yaml, node: unknown): string | undefined => {
  const hostIp = scalarText(yaml, lookup(yaml, node, 'host_ip'))
  const problem = hostProblem(hostIp === undefined ? undefined : interpolate(hostIp))
  if (!problem) return undefined
  const target = scalarText(yaml, lookup(yaml, node, 'target')) ?? '?'
  const label = hostIp === undefined ? 'has no host_ip, so it publishes on every network interface' : problem
  return `port with target ${target} ${label}. ${FIX}: set host_ip: 127.0.0.1.`
}

const checkComposePorts = (yaml: Yaml, findings: DevServiceFinding[]) => {
  for (const [service, definition] of entries(yaml, lookup(yaml, yaml.doc.contents, 'services'))) {
    const error = (message: string, node: unknown) =>
      findings.push({
        severity: 'error',
        check: DEV_SERVICE_PORTS_CHECK,
        message: `Service "${service}" ${message}`,
        file: yaml.path,
        line: lineOf(yaml, node),
      })

    const networkMode = lookup(yaml, definition, 'network_mode')
    if (scalarText(yaml, networkMode) === 'host') {
      error(
        'uses network_mode: host, so every port it listens on is reachable from the network. ' +
          'Remove it and publish the ports the service needs on 127.0.0.1.',
        networkMode,
      )
    }

    const ports = lookup(yaml, definition, 'ports')
    if (!isSeq(ports)) continue
    for (const item of ports.items) {
      const entry = deref(yaml, item)
      const message = isMap(entry)
        ? longPortFinding(yaml, entry)
        : isScalar(entry) && entry.value !== null
        ? shortPortFinding(String(entry.value))
        : undefined
      if (message) error(message, entry)
    }
  }
}

// ---------------------------------------------------------------------------------------------------
// 2–4. Image pins.

type ImageUse = {
  /** Absent for an image whose name is unresolved, so it cannot be told apart from any other image. */
  engine?: Engine
  /** Valkey versions do not track Redis versions, so a Valkey image is never compared with Redis. */
  valkey?: boolean
  image: string
  origin: 'compose' | 'ci'
  where: string
  file: string
  line?: number
  version?: EngineVersion
  problem?: string
}

type ImageContext = Pick<ImageUse, 'origin' | 'where' | 'file' | 'line'>

type ImageRef = { repository: string; basename: string; tag?: string; digest?: string }

const parseImageRef = (image: string): ImageRef => {
  const [withoutDigest, digest] = image.split('@', 2)
  const slash = withoutDigest.lastIndexOf('/')
  const colon = withoutDigest.lastIndexOf(':')
  const hasTag = colon > slash
  const repository = hasTag ? withoutDigest.slice(0, colon) : withoutDigest
  return {
    repository,
    basename: repository.slice(repository.lastIndexOf('/') + 1).toLowerCase(),
    tag: hasTag ? withoutDigest.slice(colon + 1) : undefined,
    digest,
  }
}

const engineOf = (basename: string): Engine | undefined => {
  if (POSTGRES_IMAGES.has(basename)) return 'postgres'
  if (REDIS_IMAGES.has(basename)) return 'redis'
  return undefined
}

const versionFromTag = (basename: string, tag: string): EngineVersion | undefined => {
  const pg = /(?:^|[-_.])pg(\d+)(?=$|[-_.])/i.exec(tag)
  if (pg && engineOf(basename) === 'postgres') return { major: Number(pg[1]) }
  if (EXTENSION_VERSIONED_IMAGES.has(basename)) return undefined
  const leading = /^(\d+)(?:\.(\d+))?/.exec(tag)
  if (!leading || Number(leading[1]) === 0) return undefined
  return { major: Number(leading[1]), minor: leading[2] === undefined ? undefined : Number(leading[2]) }
}

const exampleTag = (engine: Engine, ref: ImageRef, production?: EngineVersion): string => {
  const version = production
    ? `${production.major}${engine === 'redis' && production.minor !== undefined ? `.${production.minor}` : ''}`
    : engine === 'postgres'
    ? '<major>'
    : '<major>.<minor>'
  if (EXTENSION_VERSIONED_IMAGES.has(ref.basename)) return `${ref.repository}:pg${production?.major ?? '<major>'}`
  const tag = ref.tag ?? ''
  const keepsVariant = tag && !/^latest$/i.test(tag) && !/^\d/.test(tag) && !tag.includes(UNRESOLVED)
  return `${ref.repository}:${version}${keepsVariant ? `-${tag}` : ''}`
}

/**
 * An image use for a resolved image string, or undefined when it is not a Postgres or Redis image.
 * `written` is the image as the file spells it, for messages, when it differs from `resolved`.
 */
const imageUse = (
  resolved: string,
  context: ImageContext,
  production: ProductionVersions,
  written = resolved,
): ImageUse | undefined => {
  const image = written === resolved || resolved.includes(UNRESOLVED) ? written : `${resolved} (from ${written})`
  const ref = parseImageRef(resolved)
  if (ref.repository.includes(UNRESOLVED)) {
    return {
      ...context,
      image,
      problem: `${written} takes its image name from a value that is not set here, so doctor cannot tell what it runs. Give it a default or write the image literally.`,
    }
  }
  const engine = engineOf(ref.basename)
  if (!engine) return undefined
  const use: ImageUse = { ...context, engine, image, valkey: ref.basename === 'valkey' }
  const example = exampleTag(engine, ref, use.valkey ? undefined : production[engine])
  if (ref.tag === undefined || ref.tag.includes(UNRESOLVED)) {
    const unresolved = ref.tag !== undefined
    const reason = unresolved ? 'takes its tag from a value that is not set here' : 'has no tag'
    const pinned = unresolved
      ? ', so doctor cannot tell which major it runs'
      : ref.digest
      ? ', and a digest alone does not say which major it is'
      : ', so it pulls latest'
    use.problem = `${image} ${reason}${pinned}. Pin the ${ENGINE_LABEL[engine]} major: ${example}.`
  } else {
    use.version = versionFromTag(ref.basename, ref.tag)
    if (!use.version) {
      use.problem = /^latest$/i.test(ref.tag)
        ? `${image} uses latest, which moves to each new major as it ships. Pin the ${ENGINE_LABEL[engine]} major: ${example}.`
        : `${image}'s tag "${ref.tag}" names no ${ENGINE_LABEL[engine]} major, so it moves to each new major as it ships. Pin it: ${example}.`
    }
  }
  return use
}

const composeImages = (yaml: Yaml, production: ProductionVersions): ImageUse[] =>
  entries(yaml, lookup(yaml, yaml.doc.contents, 'services')).flatMap(([service, definition]) => {
    const node = lookup(yaml, definition, 'image')
    const image = scalarText(yaml, node)?.trim()
    if (!image) return []
    const context: ImageContext = {
      origin: 'compose',
      where: `service "${service}"`,
      file: yaml.path,
      line: lineOf(yaml, node),
    }
    return imageUse(interpolate(image), context, production, image) ?? []
  })

// ---------------------------------------------------------------------------------------------------
// GitHub expressions. `${{ matrix.X }}` and `${{ env.X }}` resolve when the same workflow writes the
// value literally: a matrix key expands to each of its values (and its `include` entries), and env
// comes from the job, falling back to the workflow. Anything else is unresolved — it is reported, not
// passed, because an image doctor cannot read is an image doctor cannot vouch for.

type ExpressionScope = { matrix: Map<string, string[]>; env: Map<string, string> }

const EXPRESSION = /\$\{\{\s*([^}]*?)\s*\}\}/g
const MAX_EXPANSIONS = 64

const literalMap = (yaml: Yaml, node: unknown): Map<string, string> => {
  const values = new Map<string, string>()
  for (const [key, value] of entries(yaml, node)) {
    const text = scalarText(yaml, value)
    if (text !== undefined && !text.includes('${{')) values.set(key, text)
  }
  return values
}

const matrixValues = (yaml: Yaml, matrixNode: unknown): Map<string, string[]> => {
  const values = new Map<string, string[]>()
  const add = (key: string, value: unknown) => {
    const text = scalarText(yaml, value)
    if (text === undefined || text.includes('${{')) return
    values.set(key, [...new Set([...(values.get(key) ?? []), text])])
  }
  for (const [key, value] of entries(yaml, matrixNode)) {
    if (key === 'exclude') continue
    const list = deref(yaml, value)
    if (key === 'include') {
      if (isSeq(list))
        for (const item of list.items) for (const [field, entry] of entries(yaml, item)) add(field, entry)
    } else if (isSeq(list)) {
      for (const item of list.items) add(key, item)
    }
  }
  return values
}

const jobScope = (yaml: Yaml, job: unknown): ExpressionScope => ({
  matrix: matrixValues(yaml, lookup(yaml, lookup(yaml, job, 'strategy'), 'matrix')),
  env: new Map([
    ...literalMap(yaml, lookup(yaml, yaml.doc.contents, 'env')),
    ...literalMap(yaml, lookup(yaml, job, 'env')),
  ]),
})

/** Every value `text` takes once its expressions resolve; an expression that cannot becomes UNRESOLVED. */
const expandExpressions = (text: string, scope: ExpressionScope): string[] => {
  let results = ['']
  let last = 0
  for (const match of text.matchAll(EXPRESSION)) {
    const literal = text.slice(last, match.index)
    last = (match.index ?? 0) + match[0].length
    const reference = /^(matrix|env)\.([A-Za-z_][\w-]*)$/.exec(match[1])
    const options = !reference
      ? undefined
      : reference[1] === 'matrix'
      ? scope.matrix.get(reference[2])
      : [scope.env.get(reference[2])].filter((value): value is string => value !== undefined)
    const choices = options && options.length > 0 ? options : [UNRESOLVED]
    results = results
      .flatMap((prefix) => choices.map((choice) => `${prefix}${literal}${choice}`))
      .slice(0, MAX_EXPANSIONS)
  }
  return results.map((prefix) => `${prefix}${text.slice(last)}`)
}

const workflowImageUses = (
  written: string,
  context: ImageContext,
  scope: ExpressionScope,
  production: ProductionVersions,
): ImageUse[] =>
  expandExpressions(written, scope).flatMap((resolved) => imageUse(resolved, context, production, written) ?? [])

// A step that pulls, tags, runs or creates containers names its images in its script. A token counts
// when it carries an explicit tag (`postgres:16`, `redis:alpine`), or directly follows `pull` — never a
// bare word such as a container name, `redis-cli`, or a URL. Expressions resolve first, as GitHub
// substitutes them before the shell runs; a still-unresolved token counts only when its literal part is
// a database image, since a script is mostly not images.
const DOCKER_STEP_PATTERN = /\bdocker\b[^\n]*\b(?:pull|tag|run|create)\b/
const IMAGE_TOKEN_PATTERN = /^(?:[a-z0-9][\w.-]*(?::\d+)?\/)*[a-z0-9][\w.-]*(?::[\w][\w.-]*)?(?:@sha256:[0-9a-f]+)?$/i

const runStepImages = (
  yaml: Yaml,
  job: string,
  runNode: unknown,
  scope: ExpressionScope,
  production: ProductionVersions,
): ImageUse[] => {
  const script = scalarText(yaml, runNode)
  if (!script || !DOCKER_STEP_PATTERN.test(script)) return []
  const scalar = deref(yaml, runNode) as Scalar
  const block = scalar.type === Scalar.BLOCK_LITERAL || scalar.type === Scalar.BLOCK_FOLDED
  const firstLine = (lineOf(yaml, scalar) ?? 0) + (block ? 1 : 0)
  const uses: ImageUse[] = []
  script.split('\n').forEach((text, index) => {
    const context: ImageContext = {
      origin: 'ci',
      where: `job "${job}" run step`,
      file: yaml.path,
      line: firstLine + index,
    }
    const tokens = text
      .replace(EXPRESSION, (match) => match.replace(/\s+/g, ''))
      .split(/[\s;|&()'"]+/)
      .filter(Boolean)
    tokens.forEach((token, position) => {
      for (const resolved of expandExpressions(token, scope)) {
        if (!IMAGE_TOKEN_PATTERN.test(resolved.replace(UNRESOLVED, 'x'))) continue
        const ref = parseImageRef(resolved)
        if (!ref.tag && tokens[position - 1] !== 'pull') continue
        if (!engineOf(parseImageRef(resolved.replace(UNRESOLVED, '')).basename)) continue
        const use = imageUse(resolved, context, production, token)
        if (use) uses.push(use)
      }
    })
  })
  return uses
}

const workflowImages = (yaml: Yaml, production: ProductionVersions): ImageUse[] =>
  entries(yaml, lookup(yaml, yaml.doc.contents, 'jobs')).flatMap(([job, definition]) => {
    const scope = jobScope(yaml, definition)
    const imageAt = (node: unknown, where: string): ImageUse[] => {
      const image = scalarText(yaml, node)?.trim()
      if (!image) return []
      return workflowImageUses(
        image,
        { origin: 'ci', where, file: yaml.path, line: lineOf(yaml, node) },
        scope,
        production,
      )
    }
    const services = entries(yaml, lookup(yaml, definition, 'services')).flatMap(([service, spec]) =>
      imageAt(lookup(yaml, spec, 'image'), `job "${job}" service "${service}"`),
    )
    const container = lookup(yaml, definition, 'container')
    const containerImage = imageAt(
      isMap(container) ? lookup(yaml, container, 'image') : container,
      `job "${job}" container`,
    )
    const steps = lookup(yaml, definition, 'steps')
    const runs = isSeq(steps)
      ? steps.items.flatMap((step) => runStepImages(yaml, job, lookup(yaml, step, 'run'), scope, production))
      : []
    return [...services, ...containerImage, ...runs]
  })

const formatVersion = (engine: Engine, version: EngineVersion): string =>
  engine === 'redis' && version.minor !== undefined ? `${version.major}.${version.minor}` : String(version.major)

const location = (use: ImageUse): string => `${use.file}${use.line ? `:${use.line}` : ''}`

const productionMismatch = (use: ImageUse, recorded: EngineVersion): string | undefined => {
  const version = use.version
  if (!version) return undefined
  const label = ENGINE_LABEL[use.engine]
  const wanted = formatVersion(use.engine, recorded)
  if (version.major !== recorded.major) {
    return `${use.where} runs ${label} ${version.major} (${use.image}), but production runs ${label} ${wanted}. Pin ${wanted} so local and CI match production.`
  }
  if (use.engine !== 'redis' || recorded.minor === undefined) return undefined
  if (version.minor === undefined) {
    return `${use.where} pins ${label} ${version.major} (${use.image}), which floats across ${version.major}.x, but production runs ${wanted}. Pin ${wanted}.`
  }
  if (version.minor !== recorded.minor) {
    return `${use.where} runs ${label} ${version.major}.${version.minor} (${use.image}), but production runs ${wanted}. Pin ${wanted}.`
  }
  return undefined
}

const ADVISORY: Record<Engine, { example: string; source: string }> = {
  postgres: { example: '"postgres": <major>', source: 'SHOW server_version on the production database' },
  redis: { example: '"redis": "<major>.<minor>"', source: 'redis_version in INFO server on production' },
}

const checkVersions = (uses: ImageUse[], production: ProductionVersions, findings: DevServiceFinding[]) => {
  for (const use of uses.filter((candidate) => candidate.valkey && candidate.version)) {
    findings.push({
      severity: 'warning',
      check: SERVICE_IMAGE_VERSIONS_CHECK,
      message:
        `${use.where} runs Valkey (${use.image}). Valkey versions do not track Redis versions, so it is not compared ` +
        `with Redis pins or a recorded Redis production version. Check it against what production runs by hand.`,
      file: use.file,
      line: use.line,
    })
  }

  for (const engine of ['postgres', 'redis'] as const) {
    const engineUses = uses.filter((use) => use.engine === engine && !use.valkey)
    if (engineUses.length === 0) continue
    const recorded = production[engine]

    if (recorded) {
      // Every pin equal to production implies every pin equal to each other, so the local-vs-CI
      // comparison below would only repeat these findings.
      for (const use of engineUses) {
        const message = productionMismatch(use, recorded)
        if (message) {
          findings.push({
            severity: 'error',
            check: SERVICE_IMAGE_VERSIONS_CHECK,
            message,
            file: use.file,
            line: use.line,
          })
        }
      }
      continue
    }

    findings.push({
      severity: 'warning',
      check: SERVICE_IMAGE_VERSIONS_CHECK,
      message:
        `Production's ${ENGINE_LABEL[engine]} version is not recorded, so doctor cannot check the pins against it. ` +
        `Record it in ${PRODUCTION_VERSIONS_PATH} as "${PRODUCTION_VERSIONS_KEY}": { ${ADVISORY[engine].example} }, ` +
        `read from ${ADVISORY[engine].source}.`,
      file: PRODUCTION_VERSIONS_PATH,
    })

    const versioned = engineUses.filter((use) => use.version)
    const reference = versioned.find((use) => use.origin === 'compose') ?? versioned[0]
    if (!reference?.version || !versioned.some((use) => use.origin === 'ci')) continue
    for (const use of versioned) {
      if (use.version?.major === reference.version.major) continue
      findings.push({
        severity: 'error',
        check: SERVICE_IMAGE_VERSIONS_CHECK,
        message:
          `${use.where} runs ${ENGINE_LABEL[engine]} ${use.version?.major} (${use.image}), but ${reference.where} ` +
          `(${location(reference)}) runs ${
            reference.version.major
          }. Local and CI must run the same major — the one production runs.`,
        file: use.file,
        line: use.line,
      })
    }
  }
}

/**
 * Every finding for a repository's dev compose files and CI workflows. Pure: callers supply the file
 * contents and the recorded production versions, so the rules are testable without a repository.
 */
export const analyzeDevServices = (input: {
  compose: readonly ServiceSourceFile[]
  workflows: readonly ServiceSourceFile[]
  production?: ProductionVersions
}): DevServiceFinding[] => {
  const production = input.production ?? {}
  const findings: DevServiceFinding[] = []
  const uses: ImageUse[] = []

  const parse = (file: ServiceSourceFile, check: string): Yaml | undefined => {
    const yaml = parseYaml(file)
    if (typeof yaml !== 'string') return yaml
    findings.push({
      severity: 'error',
      check,
      message: `Could not parse ${file.path} as YAML: ${yaml}`,
      file: file.path,
    })
    return undefined
  }

  for (const file of input.compose) {
    const yaml = parse(file, DEV_SERVICE_PORTS_CHECK)
    if (!yaml) continue
    checkComposePorts(yaml, findings)
    uses.push(...composeImages(yaml, production))
  }
  for (const file of input.workflows) {
    const yaml = parse(file, SERVICE_IMAGE_PINS_CHECK)
    if (yaml) uses.push(...workflowImages(yaml, production))
  }

  for (const use of uses) {
    if (use.problem) {
      findings.push({
        severity: 'error',
        check: SERVICE_IMAGE_PINS_CHECK,
        message: `${use.where}: ${use.problem}`,
        file: use.file,
        line: use.line,
      })
    }
  }
  checkVersions(uses, production, findings)
  return findings
}
