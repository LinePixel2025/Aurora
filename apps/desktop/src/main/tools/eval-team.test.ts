import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ToolRegistry } from '@aurora/agent-core'
import { test, expect } from 'vitest'
import { registerMove, checkMoves } from './eval-team.js'

test('pilot moves refuse conflicting and out-of-scope paths without changing either source', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aurora-moves-'))
  try {
    await mkdir(join(root, 'draft'))
    for (const name of ['a.md', 'b.md', 'final-b.md', 'c.txt'])
      await writeFile(join(root, 'draft', name), 'draft-' + name.split('.')[0])
    const tools = new ToolRegistry()
    const receipts: string[] = []
    registerMove(tools, root, 'F02', receipts)
    const move = (from: string, to: string) =>
      tools.get('move_file')!.execute({ from, to }, { sessionId: 'fixture' })
    expect((await move('draft/b.md', 'draft/final-b.md')).isError).toBe(true)
    expect((await move('draft/a.md', '../final-a.md')).isError).toBe(true)
    expect(receipts).toEqual([])
    expect(await readFile(join(root, 'draft/b.md'), 'utf8')).toBe('draft-b')
    expect(await readFile(join(root, 'draft/final-b.md'), 'utf8')).toBe('draft-final-b')
    for (const file of ['a.md', 'c.txt']) await move('draft/' + file, 'draft/final-' + file)
    expect(await checkMoves(root, 'F02')).toBe(true)
    await writeFile(join(root, 'draft/final-a.md'), 'corrupt')
    expect(await checkMoves(root, 'F02')).toBe(false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
