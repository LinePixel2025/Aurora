import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, expect } from 'vitest'
import { writeJsonAtomic } from './fs-json.js'

it('serializes concurrent replacements without losing the last value or leaving temporary files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aurora-registry-race-'))
  try {
    const file = join(root, 'registry.json')
    const results = await Promise.allSettled(
      Array.from({ length: 16 }, (_, id) => writeJsonAtomic(file, { id })),
    )
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(0)
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ id: 15 })
    expect(await readdir(root)).toEqual(['registry.json'])
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
})
