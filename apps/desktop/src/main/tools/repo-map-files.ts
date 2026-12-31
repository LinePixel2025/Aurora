import { createHash } from 'node:crypto'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { join, parse, relative } from 'node:path'
import { DEFAULT_SEARCH_IGNORE } from '@aurora/agent-core'
import ignore, { type Ignore } from 'ignore'

const MAX_FILE_BYTES = 256 * 1024
const MAX_IGNORE_BYTES = 64 * 1024
const MAX_VISITED_ENTRIES = 50_000
const MAX_DEPTH = 32
const IGNORED_DIRS = new Set<string>([...DEFAULT_SEARCH_IGNORE, 'generated', 'vendor', 'target'])
const PRIVATE_OR_GENERATED =
  /(?:^|[._-])(?:credentials?|secrets?|passwords?|tokens?|keystore|id_rsa|id_ed25519)(?:[._-]|$)|(?:\.min\.[cm]?js|\.map|\.pem|\.key|\.pfx|\.p12|\.crt|\.jks|\.lock|\.tsbuildinfo)$/i
const DECODER = new TextDecoder('utf-8', { fatal: true })

export interface RepoFile {
  text: string
  bytes: number
  version: string
}

type IgnoreRule = { directory: string; matcher: Ignore }

/** Each query uses fresh rules. Cached AST entries never bypass an updated ignore file. */
export class RepoMapFiles {
  readonly #rules = new Map<string, Promise<readonly IgnoreRule[] | undefined>>()
  incomplete = false

  constructor(readonly root: string) {}

  static async canonicalRoot(path: string): Promise<string | undefined> {
    const root = await realpath(path).catch(() => undefined)
    if (root === undefined || root === parse(root).root) return undefined
    return (await lstat(root).catch(() => undefined))?.isDirectory() ? root : undefined
  }

  async directoryAvailable(directory: string): Promise<boolean> {
    return (await this.#directoryRules(directory)) !== undefined
  }

  async read(relativePath: string): Promise<RepoFile | undefined> {
    const parts = relativePath.split('/')
    if (parts.some(excludedName)) return undefined
    const path = join(this.root, ...parts)
    const rules = await this.#directoryRules(parts.slice(0, -1).join('/'))
    if (rules === undefined || ignoredBy(rules, relativePath)) return undefined
    try {
      const data = await readBounded(path, MAX_FILE_BYTES)
      if (data === undefined || data.includes(0)) return undefined
      const text = decodeText(data)
      if (text === undefined) return undefined
      return {
        bytes: data.length,
        text,
        version: createHash('sha256').update(data).digest('hex'),
      }
    } catch {
      this.incomplete = true
      return undefined
    }
  }

  async revision(): Promise<string | undefined> {
    try {
      const head = await readBounded(join(this.root, '.git', 'HEAD'), 1024)
      return head?.toString('utf8')
    } catch {
      return undefined
    }
  }

  async *paths(scope = ''): AsyncGenerator<string> {
    const pending = [scope]
    let visited = 0
    while (pending.length > 0) {
      const directory = pending.pop()!
      const rules = await this.#directoryRules(directory)
      if (rules === undefined) continue
      const dir = join(this.root, directory)
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => undefined)
      if (entries === undefined || !(await canonical(dir))) {
        this.incomplete = true
        continue
      }
      entries.sort((left, right) => (left.name < right.name ? -1 : Number(left.name > right.name)))
      const subdirectories: string[] = []
      for (const entry of entries) {
        if (++visited > MAX_VISITED_ENTRIES) {
          this.incomplete = true
          return
        }
        if (excludedName(entry.name)) continue
        const path = directory ? `${directory}/${entry.name}` : entry.name
        if (entry.isDirectory()) {
          if (ignoredBy(rules, `${path}/`)) continue
          if (path.split('/').length >= MAX_DEPTH) this.incomplete = true
          else subdirectories.push(path)
        } else if (entry.isFile() && !ignoredBy(rules, path)) yield path
      }
      pending.push(...subdirectories.reverse())
    }
  }

  #directoryRules(directory: string): Promise<readonly IgnoreRule[] | undefined> {
    let rules = this.#rules.get(directory)
    if (rules === undefined) {
      rules = this.#loadRules(directory)
      this.#rules.set(directory, rules)
    }
    return rules
  }

  async #loadRules(directory: string): Promise<readonly IgnoreRule[] | undefined> {
    const dir = join(this.root, directory)
    try {
      const parts = directory ? directory.split('/') : []
      if (parts.length >= MAX_DEPTH || parts.some(excludedName) || !(await canonical(dir))) {
        return undefined
      }
      if (!(await lstat(dir)).isDirectory()) return undefined
      const inherited = directory
        ? await this.#directoryRules(
            directory.includes('/') ? directory.slice(0, directory.lastIndexOf('/')) : '',
          )
        : []
      if (inherited === undefined || (directory && ignoredBy(inherited, `${directory}/`))) {
        return undefined
      }
      const rules = [...inherited]
      if (!directory) {
        const excludeFile = join(this.root, '.git', 'info', 'exclude')
        const exclude = await readRule(excludeFile)
        if (exclude !== undefined) rules.push({ directory, matcher: exclude })
      }
      const local = await readRule(join(dir, '.gitignore'))
      if (local !== undefined) rules.push({ directory, matcher: local })
      return rules
    } catch {
      this.incomplete = true
      return undefined
    }
  }
}

export function repoMapChangeRelevant(relativePath: string | null): boolean {
  if (relativePath === null) return true
  const path = relativePath.replaceAll('\\', '/')
  if (path === '.git' || path === '.git/HEAD' || path === '.git/info/exclude') return true
  const parts = path.split('/')
  return parts.every((part, i) =>
    i === parts.length - 1 && part === '.gitignore' ? true : !excludedName(part),
  )
}

function excludedName(name: string): boolean {
  const lower = name.toLowerCase()
  return (
    name === '' ||
    name.startsWith('.') ||
    name.includes('\\') ||
    Array.from(name).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) ||
    IGNORED_DIRS.has(lower) ||
    lower.endsWith('-lock.yaml') ||
    lower.endsWith('-lock.json') ||
    PRIVATE_OR_GENERATED.test(name)
  )
}

function decodeText(data: Buffer): string | undefined {
  try {
    return DECODER.decode(data)
  } catch {
    return undefined
  }
}

function ignoredBy(rules: readonly IgnoreRule[], path: string): boolean {
  let ignored = false
  for (const { directory, matcher } of rules) {
    const candidate = directory ? path.slice(directory.length + 1) : path
    const verdict = matcher.test(candidate)
    if (verdict.ignored || verdict.unignored) ignored = verdict.ignored
  }
  return ignored
}

async function readRule(path: string): Promise<Ignore | undefined> {
  const data = await readBounded(path, MAX_IGNORE_BYTES, true)
  if (data === undefined) return undefined
  return ignore({ ignorecase: process.platform === 'win32' }).add(DECODER.decode(data))
}

async function canonical(path: string): Promise<boolean> {
  const resolved = await realpath(path).catch(() => undefined)
  return resolved !== undefined && relative(resolved, path) === ''
}

async function readBounded(
  path: string,
  maxBytes: number,
  rule = false,
): Promise<Buffer | undefined> {
  const before = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined
    throw error
  })
  if (!before) return undefined
  if (!before.isFile() || before.size > maxBytes || !(await canonical(path))) {
    if (rule) throw new Error('Ignore file cannot be read safely')
    return undefined
  }
  const file = await open(path, 'r')
  try {
    const opened = await file.stat()
    if (opened.dev !== before.dev || opened.ino !== before.ino || !opened.isFile()) {
      if (rule) throw new Error('Ignore file changed before opening')
      return undefined
    }
    const data = Buffer.allocUnsafe(before.size + 1)
    let total = 0
    while (total < data.length) {
      const { bytesRead } = await file.read(data, total, data.length - total, total)
      if (bytesRead === 0) break
      total += bytesRead
    }
    const after = await lstat(path)
    if (
      total !== before.size ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      !(await canonical(path))
    ) {
      if (rule) throw new Error('Ignore file changed during read')
      return undefined
    }
    return data.subarray(0, total)
  } finally {
    await file.close()
  }
}
