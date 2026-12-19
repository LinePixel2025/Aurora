import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CenterUploadError, httpOriginOf, uploadFileToCenter } from './ingest.js'

const dirs: string[] = []

afterEach(async () => {
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true })
})

async function tempFile(name: string, content: string): Promise<string> {
  const dir = await fs.mkdtemp(join(tmpdir(), 'aurora-upload-test-'))
  dirs.push(dir)
  const file = join(dir, name)
  await fs.writeFile(file, content, 'utf8')
  return file
}

const uploadBase = {
  serverUrl: 'ws://127.0.0.1:8787',
  token: 'client-token',
  clientId: 'client-1',
}

describe('httpOriginOf · 服务器地址折算', () => {
  it('ws(s)/http(s) 都折算成 HTTP origin；非法地址返回 undefined', () => {
    expect(httpOriginOf('ws://10.0.0.2:8787')).toBe('http://10.0.0.2:8787')
    expect(httpOriginOf('wss://center.example.com')).toBe('https://center.example.com')
    expect(httpOriginOf('http://center.example.com/')).toBe('http://center.example.com')
    expect(httpOriginOf('https://center.example.com/base')).toBe('https://center.example.com')
    expect(httpOriginOf('not-a-url')).toBeUndefined()
    expect(httpOriginOf('ftp://center.example.com')).toBeUndefined()
  })
})

describe('CenterUploadError · 错误码', () => {
  it('携带结构化错误码供日志与回执区分', () => {
    const error = new CenterUploadError('未配置', 'E_NOT_CONFIGURED')
    expect(error.code).toBe('E_NOT_CONFIGURED')
    expect(error.message).toBe('未配置')
  })
})

describe('uploadFileToCenter · 上传进度与中断', () => {
  it('上传正文确实是文件内容，并按字节回调进度', async () => {
    const path = await tempFile('课程表.xlsx', 'hello world')
    const onProgress = vi.fn()
    let sent = 0
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      const body = init?.body as ReadableStream<Uint8Array> | undefined
      if (body !== undefined) {
        const reader = body.getReader()
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          sent += value?.byteLength ?? 0
        }
      }
      return new Response(JSON.stringify({ fileId: 'f-1', name: '课程表.xlsx', size: 11 }), {
        headers: { 'Content-Type': 'application/json' },
      })
    }) as unknown as typeof fetch

    const result = await uploadFileToCenter({
      ...uploadBase,
      path,
      fetchImpl,
      onProgress,
    })

    expect(result.fileId).toBe('f-1')
    // 正文真的带上了文件内容
    expect(sent).toBe(11)
    // 进度按字节回调（上传路径此前完全没有进度上报）
    expect(onProgress).toHaveBeenCalled()
    expect(onProgress.mock.calls.at(-1)?.[0].sentBytes).toBe(11)
    expect(onProgress.mock.calls.at(-1)?.[0].totalBytes).toBe(11)
  })

  it('反向代理子路径部署时请求保留 /center 前缀', async () => {
    const path = await tempFile('a.txt', 'hello')
    let requested = ''
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      requested = url
      const body = init?.body as ReadableStream<Uint8Array>
      await body.getReader().read()
      return new Response(JSON.stringify({ fileId: 'f-1', name: 'a.txt', size: 5 }), {
        headers: { 'Content-Type': 'application/json' },
      })
    }) as unknown as typeof fetch
    const result = await uploadFileToCenter({
      ...uploadBase,
      serverUrl: 'https://center.example/center',
      path,
      fetchImpl,
    })
    expect(requested).toBe('https://center.example/center/api/ingest/files')
    expect(result.url).toBe('https://center.example/center/api/files/f-1')
  })

  it('中断信号：上传被取消时报 E_CANCELLED（取消 ≠ 失败）', async () => {
    const path = await tempFile('a.bin', 'hello')
    const controller = new AbortController()
    const fetchImpl = (async () => {
      controller.abort()
      const error = new Error('aborted')
      error.name = 'AbortError'
      throw error
    }) as unknown as typeof fetch

    await expect(
      uploadFileToCenter({
        ...uploadBase,
        path,
        fetchImpl,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ code: 'E_CANCELLED' })
  })
})
