import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, expect, vi } from 'vitest'
import { writeTextAtomic } from './atomic-text.js'

it.runIf(process.platform === 'win32')(
  'retries a locked index, preserves the last good copy and recovers after permanent denial',
  async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'aurora-index-lock-'))
    const path = join(root, 'INDEX.md')
    const denied = Object.assign(new Error('locked'), { code: 'EPERM' })
    const rename = vi.spyOn(fs, 'rename')
    try {
      rename.mockRejectedValueOnce(denied)
      await writeTextAtomic(path, 'first')
      expect(rename).toHaveBeenCalledTimes(2)
      rename.mockRejectedValue(denied)
      await expect(writeTextAtomic(path, 'lost')).rejects.toBe(denied)
      expect(rename).toHaveBeenCalledTimes(7)
      expect(await fs.readFile(path, 'utf8')).toBe('first')
      expect(await fs.readdir(root)).toEqual(['INDEX.md'])
      rename.mockRestore()
      await writeTextAtomic(path, 'next')
      expect(await fs.readFile(path, 'utf8')).toBe('next')
    } finally {
      rename.mockRestore()
      await fs.rm(root, { recursive: true, force: true })
    }
  },
)
