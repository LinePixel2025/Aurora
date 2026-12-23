import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createMcpImagePersister } from './mcp.js'

describe('MCP 图片落盘端口', () => {
  it('按内容哈希写入用户目录，并返回可跨轮重放的 ToolImage', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aurora-mcp-image-'))
    try {
      const persist = createMcpImagePersister(dir)
      const dataBase64 = Buffer.from('fake-png-bytes').toString('base64')
      const first = await persist({ dataBase64, mimeType: 'image/png', name: 'demo.png' })
      const second = await persist({ dataBase64, mimeType: 'image/png' })
      expect(first.path).toBe(second.path)
      expect(first.path.endsWith('.png')).toBe(true)
      expect(await readFile(first.path, 'utf8')).toBe('fake-png-bytes')
      expect(first.image).toMatchObject({ mimeType: 'image/png', dataBase64, name: 'demo.png' })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('拒绝非图片 MIME 与超限内容', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aurora-mcp-image-'))
    try {
      const persist = createMcpImagePersister(dir)
      await expect(persist({ dataBase64: 'eA==', mimeType: 'text/plain' })).rejects.toThrow(
        '不支持的 MCP 图片类型',
      )
      await expect(persist({ dataBase64: '', mimeType: 'image/png' })).rejects.toThrow('为空')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
