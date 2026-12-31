import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { cpus, release, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createRepoMapTool, readRepoMapQuery, type RepoMapQuery } from '@aurora/agent-core'
import type { UtilityProcess } from 'electron'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { RepoMapIndex } from './repo-map-index.js'
import { createRepoMapPort, type RepoMapRequest } from './repo-map-port.js'

interface ExpectedLocation extends RepoMapQuery {
  path: string
  line: number
}

const fixture = JSON.parse(
  readFileSync(
    new URL(
      '../../../../../plans/agent-core-upgrade/artifacts/07/retrieval-fixture.json',
      import.meta.url,
    ),
    'utf8',
  ),
) as {
  files: Record<string, string>
  queries: ExpectedLocation[]
  misses: RepoMapQuery[]
}

const benchmarkPath = process.env.AURORA_REPO_MAP_BENCH

async function writeFixture(
  root: string,
  path: string,
  content: string | Uint8Array,
): Promise<void> {
  const file = join(root, path)
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, content)
}

describe('repository map', () => {
  let sandbox: string
  let root: string
  let index: RepoMapIndex

  beforeEach(async () => {
    sandbox = await mkdtemp(join(tmpdir(), 'aurora-repo-map-'))
    root = join(sandbox, 'project')
    index = new RepoMapIndex()
    await Promise.all(
      Object.entries(fixture.files).map(([path, content]) => writeFixture(root, path, content)),
    )
  })

  afterEach(async () => {
    index.dispose()
    await rm(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  it('finds the checked path and line for all 30 independent queries', async () => {
    expect(fixture.queries).toHaveLength(30)
    for (const { path, line, ...query } of fixture.queries) {
      const result = await index.query(root, query)
      expect(result.source, JSON.stringify(query)).toBe('index')
      expect(result.hits, JSON.stringify(query)).toContainEqual(
        expect.objectContaining({ path, line, version: expect.stringMatching(/^[0-9a-f]{64}$/) }),
      )
      expect(result.hits.length).toBeLessThanOrEqual(5)
    }
  })

  it('returns no candidate for the wrong scope, hidden files, a binary file, or a linked directory', async () => {
    const outsider = join(sandbox, 'other-project')
    await writeFixture(outsider, 'foreign.ts', 'export const connect = true\n')
    await writeFixture(root, 'binary.ts', Uint8Array.from([0, 11, 22]))
    await symlink(outsider, join(root, 'linked'), 'junction')
    for (const query of [
      ...fixture.misses,
      { kind: 'path', term: 'binary.ts' },
      { kind: 'path', term: 'foreign.ts' },
    ] satisfies RepoMapQuery[]) {
      expect((await index.query(root, query)).hits, JSON.stringify(query)).toEqual([])
    }
    expect((await index.query(outsider, { kind: 'symbol', term: 'connect' })).hits[0]?.path).toBe(
      'foreign.ts',
    )
    expect(
      (await index.query(root, { kind: 'symbol', term: 'connect', scope: 'linked' })).hits,
    ).toEqual([])
  })

  it('invalidates renamed, deleted, edited, and newly ignored paths and a changed Git HEAD', async () => {
    await writeFixture(root, '.git/HEAD', 'ref: refs/heads/main\n')
    const query = { kind: 'symbol', term: 'validateForm' } as const
    const original = (await index.query(root, query)).hits[0]!
    expect(original.path).toBe('packages/ui/src/forms.ts')
    const relocated = 'packages/ui/src/validation.ts'
    await rename(join(root, original.path), join(root, relocated))
    await writeFixture(root, '.git/HEAD', 'ref: refs/heads/feature\n')
    await writeFixture(root, relocated, '\nexport const validateForm = () => true\n')
    const current = (await index.query(root, query)).hits[0]!
    expect(current).toMatchObject({ path: relocated, line: 2 })
    expect(current.version).not.toBe(original.version)
    await writeFixture(root, 'packages/ui/.gitignore', 'src/validation.ts\n')
    expect((await index.query(root, query)).hits).toEqual([])
    await rm(join(root, relocated))
    await writeFixture(root, 'packages/ui/.gitignore', '')
    expect((await index.query(root, query)).hits).toEqual([])
  })

  it('uses bounded literal search when indexing is disabled, with the same visibility rules', async () => {
    const result = await index.query(root, { kind: 'symbol', term: 'legacyTextMarker' }, true)
    expect(result).toMatchObject({
      source: 'text',
      hits: [{ path: 'docs/architecture.md', line: 2, reason: 'text' }],
    })
    expect(
      (await index.query(root, { kind: 'symbol', term: 'hiddenFromProjectMap' }, true)).hits,
    ).toEqual([])
  })

  it.skipIf(!benchmarkPath)(
    'measures cold build and hot top-five retrieval on 10,000 source files',
    async () => {
      const baselineRss = process.memoryUsage().rss
      const small = await measure(index, root)
      index.dispose()
      for (let group = 0; group < 40; group++) {
        const folder = `background/group-${String(group).padStart(2, '0')}`
        await mkdir(join(root, folder), { recursive: true })
        await Promise.all(
          Array.from({ length: 250 }, (_, i) =>
            writeFile(
              join(root, folder, `entry-${i}.ts`),
              `export const synthetic${group}_${i} = ${i}\n`,
            ),
          ),
        )
      }
      const large = await measure(index, root)
      const summary = {
        node: process.version,
        platform: process.platform,
        os: release(),
        cpu: cpus()[0]?.model,
        syntheticFiles: 10_000,
        small,
        large,
        rssDeltaMiB: Math.round((process.memoryUsage().rss - baselineRss) / 1024 ** 2),
      }
      await writeFile(benchmarkPath!, `${JSON.stringify(summary, null, 2)}\n`)
      expect(small.topFive).toBeGreaterThanOrEqual(27)
      expect(large.topFive).toBeGreaterThanOrEqual(27)
      expect(large.incomplete).toBe(false)
      expect(large.hotP95Ms).toBeLessThanOrEqual(500)
    },
    60_000,
  )
})

async function measure(index: RepoMapIndex, root: string) {
  let start = performance.now()
  const cold = await index.query(root, { kind: 'path', term: 'package.json' })
  const coldMs = Math.round(performance.now() - start)
  const times: number[] = []
  let topFive = 0
  let incomplete = cold.incomplete
  for (const { path, line, ...query } of fixture.queries) {
    start = performance.now()
    const result = await index.query(root, query)
    times.push(performance.now() - start)
    if (result.hits.some((hit) => hit.path === path && hit.line === line)) topFive++
    incomplete ||= result.incomplete
  }
  times.sort((a, b) => a - b)
  return {
    topFive,
    total: times.length,
    coldMs,
    hotP95Ms: Math.ceil(times[Math.ceil(times.length * 0.95) - 1]!),
    incomplete,
  }
}

describe('repository map tool and utility process port', () => {
  class FakeWorker extends EventEmitter {
    killed = false
    constructor(readonly onRequest: (request: RepoMapRequest, child: FakeWorker) => void) {
      super()
    }
    postMessage(request: RepoMapRequest) {
      this.onRequest(request, this)
    }
    kill() {
      this.killed = true
      this.emit('exit', 0)
      return true
    }
  }

  it('rejects absolute, escaping, and caller-chosen roots before running the port', async () => {
    const tool = createRepoMapTool({
      query: () => {
        throw new Error('Port must not run')
      },
    })
    for (const scope of [
      '../foreign',
      'src/../../foreign',
      'C:\\work',
      '\\\\srv\\repo',
      '/tmp',
      'src\u0000',
    ]) {
      expect(
        (await tool.execute({ kind: 'symbol', term: 'connect', scope }, { sessionId: 'x' }))
          .isError,
      ).toBe(true)
    }
    expect(readRepoMapQuery({ kind: 'path', term: 'x', root: 'foreign' })).toBeUndefined()
    expect(readRepoMapQuery({ kind: 'symbol', term: 'connect', scope: 'src\\ui/' })?.scope).toBe(
      'src/ui',
    )
  })

  it.each(['exit', 'timeout'])(
    'restarts after worker %s and returns a bounded text result',
    async (failure) => {
      const calls: RepoMapRequest[] = []
      const workers: FakeWorker[] = []
      const port = createRepoMapPort({
        enabled: () => true,
        projectRootOf: () => 'bound',
        indexTimeoutMs: 20,
        fork: () => {
          const child = new FakeWorker((request, current) => {
            calls.push(request)
            if (request.textOnly)
              current.emit('message', {
                id: request.id,
                result: { source: 'text', hits: [], incomplete: false },
              })
            else if (failure === 'exit') current.emit('exit', 1)
          })
          workers.push(child)
          return child as unknown as UtilityProcess
        },
      })
      try {
        expect((await port.query('x', { kind: 'symbol', term: 'value' })).source).toBe('text')
        expect(calls.map(({ root, textOnly }) => [root, textOnly])).toEqual([
          ['bound', false],
          ['bound', true],
        ])
        expect(workers).toHaveLength(2)
        expect(workers[0]?.killed).toBe(failure === 'timeout')
      } finally {
        port.dispose()
      }
      expect(workers[1]?.killed).toBe(true)
    },
  )

  it('discards results when project binding changes and avoids spawning for an unbound session', async () => {
    let root: string | undefined
    const worker = new FakeWorker((request, child) => {
      root = 'new'
      child.emit('message', {
        id: request.id,
        result: { source: 'index', hits: [{ path: 'old.ts' }], incomplete: false },
      })
    })
    let forks = 0
    const port = createRepoMapPort({
      enabled: () => true,
      projectRootOf: () => root,
      fork: () => {
        forks++
        return worker as unknown as UtilityProcess
      },
    })
    try {
      const query = { kind: 'symbol', term: 'value' } as const
      expect(await port.query('x', query)).toMatchObject({ reason: 'no-project', hits: [] })
      expect(forks).toBe(0)
      root = 'old'
      expect(await port.query('x', query)).toMatchObject({ reason: 'binding-changed', hits: [] })
      expect(forks).toBe(1)
    } finally {
      port.dispose()
    }
  })
})
