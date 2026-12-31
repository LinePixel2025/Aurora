import { watch, type FSWatcher } from 'node:fs'
import { posix } from 'node:path'
import {
  REPO_MAP_LIMIT,
  type RepoMapHit,
  type RepoMapQuery,
  type RepoMapResult,
} from '@aurora/agent-core'
import { RepoMapFiles, repoMapChangeRelevant } from './repo-map-files.js'
import type { RepoMapEntry } from './repo-map-parse.js'

const MAX_WORKTREES = 2
const MAX_FILES = 12_000
const MAX_SCAN_BYTES = 48 * 1024 * 1024
const MAX_ENTRIES = 80_000
const MAX_INDEX_MS = 12_000
const MAX_TEXT_MS = 3_000

interface Candidate extends RepoMapEntry, Omit<RepoMapHit, 'reason' | 'line'> {}

interface IndexSnapshot {
  generation: number
  revision: string | undefined
  candidates: Candidate[]
  incomplete: boolean
}

interface Workspace {
  generation: number
  watcher?: FSWatcher
  snapshot?: IndexSnapshot
}

/** One instance per utility process. Requests are serialized by the worker. */
export class RepoMapIndex {
  readonly #workspaces = new Map<string, Workspace>()

  dispose(): void {
    for (const workspace of this.#workspaces.values()) workspace.watcher?.close()
    this.#workspaces.clear()
  }

  async query(
    requestedRoot: string,
    query: RepoMapQuery,
    textOnly = false,
  ): Promise<RepoMapResult> {
    const root = await RepoMapFiles.canonicalRoot(requestedRoot)
    if (root === undefined)
      return { source: 'unavailable', hits: [], incomplete: false, reason: 'no-project' }
    const files = new RepoMapFiles(root)
    if (!(await files.directoryAvailable(query.scope ?? ''))) {
      return {
        source: 'unavailable',
        hits: [],
        incomplete: files.incomplete,
        reason: 'scope-unavailable',
      }
    }
    const result = textOnly ? await textSearch(files, query) : await this.#indexSearch(files, query)
    if ((await RepoMapFiles.canonicalRoot(requestedRoot)) !== root) {
      return { source: 'unavailable', hits: [], incomplete: false, reason: 'binding-changed' }
    }
    return result
  }

  async #indexSearch(
    files: RepoMapFiles,
    query: RepoMapQuery,
    retry = true,
  ): Promise<RepoMapResult> {
    const workspace = this.#workspace(files.root)
    const revision = await files.revision()
    const cached = workspace.snapshot
    const generation = workspace.generation
    const snapshot =
      cached?.generation === generation && cached.revision === revision
        ? cached
        : await buildIndex(files, generation, revision)

    const hits = topCandidates(snapshot.candidates, query)
    const verification = new RepoMapFiles(files.root)
    const valid = await Promise.all(
      hits.map(async (hit) => (await verification.read(hit.path))?.version === hit.version),
    )
    if (
      valid.includes(false) ||
      generation !== workspace.generation ||
      revision !== (await files.revision())
    ) {
      delete workspace.snapshot
      // Fresh traversal skips files made inaccessible since the index was built.
      const fresh = new RepoMapFiles(files.root)
      return retry ? this.#indexSearch(fresh, query, false) : textSearch(fresh, query)
    }
    if (workspace.watcher && !snapshot.incomplete) workspace.snapshot = snapshot
    if (
      hits.length === 0 &&
      query.kind !== 'path' &&
      query.kind !== 'script' &&
      query.kind !== 'package'
    ) {
      const fallback = await textSearch(files, query, true)
      if (fallback.hits.length > 0) return fallback
    }
    return { source: 'index', hits, incomplete: snapshot.incomplete || files.incomplete }
  }

  #workspace(root: string): Workspace {
    const existing = this.#workspaces.get(root)
    if (existing) {
      this.#workspaces.delete(root)
      this.#workspaces.set(root, existing)
      return existing
    }
    if (this.#workspaces.size >= MAX_WORKTREES) {
      const oldest = this.#workspaces.keys().next().value!
      this.#workspaces.get(oldest)?.watcher?.close()
      this.#workspaces.delete(oldest)
    }
    const workspace: Workspace = { generation: 0 }
    try {
      const watcher = watch(root, { recursive: true, persistent: false }, (_, path) => {
        if (repoMapChangeRelevant(path)) workspace.generation++
      })
      watcher.on('error', () => {
        watcher.close()
        workspace.generation++
        delete workspace.watcher
        delete workspace.snapshot
      })
      workspace.watcher = watcher
    } catch {
      // Without a reliable watcher, every query builds a fresh snapshot.
    }
    this.#workspaces.set(root, workspace)
    return workspace
  }
}

async function buildIndex(
  files: RepoMapFiles,
  generation: number,
  revision: string | undefined,
): Promise<IndexSnapshot> {
  const { parseRepoMapEntries } = await import('./repo-map-parse.js')
  const scan = new ScanBudget(MAX_INDEX_MS)
  const candidates: Candidate[] = []
  let pending: string[] = []
  const addBatch = async () => {
    const entries = await Promise.all(
      pending.map(async (path) => ({ path, file: await files.read(path) })),
    )
    pending = []
    for (const { path, file } of entries) {
      if (!file) continue
      if (scan.bytes + file.bytes > MAX_SCAN_BYTES || candidates.length >= MAX_ENTRIES) {
        scan.incomplete = true
        return
      }
      scan.bytes += file.bytes
      candidates.push({
        path,
        version: file.version,
        kind: 'path',
        term: path,
        line: 1,
        reason: 'path',
      })
      for (const entry of parseRepoMapEntries(path, file.text)) {
        if (candidates.length >= MAX_ENTRIES) {
          scan.incomplete = true
          return
        }
        candidates.push({ ...entry, path, version: file.version })
      }
    }
  }
  for await (const path of files.paths()) {
    if (!scan.next()) break
    pending.push(path)
    if (pending.length === 16) await addBatch()
    if (scan.incomplete) break
  }
  if (pending.length > 0) await addBatch()
  return { generation, revision, candidates, incomplete: scan.incomplete || files.incomplete }
}

async function textSearch(
  files: RepoMapFiles,
  query: RepoMapQuery,
  unsupportedOnly = false,
): Promise<RepoMapResult> {
  const scan = new ScanBudget(MAX_TEXT_MS)
  const candidates: Candidate[] = []
  const term = query.term.toLowerCase()
  for await (const path of files.paths(query.scope)) {
    if (!scan.next()) break
    if (unsupportedOnly && /(?:^|\/)package\.json$|\.(?:[cm]?[jt]s|[jt]sx|vue)$/i.test(path))
      continue
    if (query.kind === 'path' && !path.toLowerCase().includes(term.replaceAll('\\', '/'))) continue
    const file = await files.read(path)
    if (!file) continue
    scan.bytes += file.bytes
    const line = query.kind === 'path' ? 1 : firstTextLine(file.text, term)
    if (line === 0) continue
    candidates.push({
      path,
      version: file.version,
      kind: query.kind,
      term: query.kind === 'path' ? path : query.term,
      line,
      reason: query.kind === 'path' ? 'path' : 'text',
    })
  }
  return {
    source: 'text',
    hits: topCandidates(candidates, query),
    incomplete: scan.incomplete || files.incomplete,
  }
}

function firstTextLine(text: string, term: string): number {
  const line = text.split(/\r\n|\n|\r/).findIndex((value) => value.toLowerCase().includes(term))
  return line + 1
}

function topCandidates(candidates: Candidate[], query: RepoMapQuery): RepoMapHit[] {
  const term = (query.kind === 'path' ? query.term.replaceAll('\\', '/') : query.term).toLowerCase()
  const scope = query.scope === undefined ? '' : `${query.scope}/`
  const withinScope = process.platform === 'win32' ? scope.toLowerCase() : scope
  const ranked = candidates.flatMap((candidate) => {
    const path = process.platform === 'win32' ? candidate.path.toLowerCase() : candidate.path
    if (candidate.kind !== query.kind || !path.startsWith(withinScope)) return []
    const label = candidate.term.toLowerCase()
    const score =
      label === term
        ? 3
        : candidate.kind === 'path' && posix.basename(label) === term
          ? 2
          : label.includes(term)
            ? 1
            : 0
    return score === 0 ? [] : [{ candidate, score }]
  })
  ranked.sort(
    (a, b) =>
      b.score - a.score ||
      a.candidate.path.localeCompare(b.candidate.path) ||
      a.candidate.line - b.candidate.line,
  )
  const hits: RepoMapHit[] = []
  const seen = new Set<string>()
  for (const {
    candidate: { path, line, version, reason },
  } of ranked) {
    const key = `${path}:${line}`
    if (seen.has(key)) continue
    seen.add(key)
    hits.push({ path, line, version, reason })
    if (hits.length === REPO_MAP_LIMIT) break
  }
  return hits
}

class ScanBudget {
  readonly #deadline: number
  #files = 0
  bytes = 0
  incomplete = false

  constructor(maxMs: number) {
    this.#deadline = performance.now() + maxMs
  }

  next(): boolean {
    this.incomplete =
      ++this.#files > MAX_FILES ||
      this.bytes >= MAX_SCAN_BYTES ||
      performance.now() >= this.#deadline
    return !this.incomplete
  }
}
