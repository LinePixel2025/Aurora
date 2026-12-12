import { afterEach, describe, expect, it, vi } from 'vitest'

const { transferPrepare, transferUpload, transferSend } = vi.hoisted(() => ({
  transferPrepare: vi.fn(),
  transferUpload: vi.fn(),
  transferSend: vi.fn(),
}))

vi.mock('./api', () => {
  class ApiError extends Error {
    readonly status: number

    constructor(message: string, status: number) {
      super(message)
      this.name = 'ApiError'
      this.status = status
    }
  }
  return { ApiError, api: { transferPrepare, transferUpload, transferSend } }
})

import { ApiError } from './api'
import { TransferError, transferFile } from './file-transfer'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetAllMocks()
})

function setup(size = 5): File {
  vi.stubGlobal('window', {
    location: { origin: 'https://center.example' },
    setTimeout,
    clearTimeout,
  })
  return { name: 'sample.txt', size } as File
}

/** 合成一个同步触发的 XHR：send() 里按给定状态 / 正文走 onload */
function stubXhr(body: string, status = 200): void {
  vi.stubGlobal(
    'XMLHttpRequest',
    class {
      upload: {
        onprogress:
          ((event: { lengthComputable: boolean; loaded: number; total: number }) => void) | null
      } = { onprogress: null }
      status = 0
      responseText = ''
      timeout = 0
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      ontimeout: (() => void) | null = null
      onabort: (() => void) | null = null

      open(): void {}
      setRequestHeader(): void {}
      send(): void {
        this.upload.onprogress?.({
          lengthComputable: true,
          loaded: 1,
          total: 1,
        })
        this.status = status
        this.responseText = body
        this.onload?.()
      }
    },
  )
}

describe('web file transfer · forced modes', () => {
  it('relay：准备 → 上传 → 下发，全程不碰局域网', async () => {
    const file = setup()
    transferPrepare.mockResolvedValue({
      mode: 'relay',
      maxBytes: 500 * 1024 * 1024,
      uploadUrl: '/api/transfer/upload?clientId=client',
    })
    transferUpload.mockResolvedValue({
      fileId: 'file-id',
      name: file.name,
      size: file.size,
      mode: 'relay',
      maxBytes: 500 * 1024 * 1024,
    })
    transferSend.mockResolvedValue({ ok: true, path: 'D:/Downloads/sample.txt' })

    const result = await transferFile(file, 'client', 'relay', vi.fn())
    expect(result).toEqual({ ok: true, path: 'D:/Downloads/sample.txt', channel: 'relay' })
    expect(transferPrepare).toHaveBeenCalledWith({
      clientId: 'client',
      name: 'sample.txt',
      size: 5,
      mode: 'relay',
    })
    expect(transferUpload).toHaveBeenCalledWith(file, 'client', expect.any(Function))
    expect(transferSend).toHaveBeenCalledWith('client', 'file-id')
  })

  it('relay：本地预检超限直接报原因，不发起上传', async () => {
    const file = setup(600 * 1024 * 1024)
    transferPrepare.mockResolvedValue({
      mode: 'relay',
      maxBytes: 500 * 1024 * 1024,
      uploadUrl: '/api/transfer/upload',
    })
    let caught: unknown
    try {
      await transferFile(file, 'client', 'relay', vi.fn())
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(TransferError)
    expect((caught as TransferError).code).toBe('E_RELAY_TOO_LARGE')
    expect((caught as Error).message).toContain('超过 Center 中转上限')
    expect(transferUpload).not.toHaveBeenCalled()
  })

  it('relay：服务器 413 原样作为原因，不回落局域网', async () => {
    const file = setup()
    transferPrepare.mockRejectedValue(
      new ApiError('文件 600 MB 超过 Center 中转上限（500 MB；普通用户）', 413),
    )
    await expect(transferFile(file, 'client', 'relay', vi.fn())).rejects.toThrow(
      /超过 Center 中转上限/,
    )
    expect(transferUpload).not.toHaveBeenCalled()
  })

  it('lan：成功直传后不调用中转上传 / 下发', async () => {
    const file = setup()
    transferPrepare.mockResolvedValue({
      mode: 'lan',
      urls: ['http://192.168.1.2:1234/receive'],
      token: 'ticket',
      maxBytes: null,
    })
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ready: true }) }),
    )
    stubXhr(JSON.stringify({ path: 'download/sample.txt' }))

    const result = await transferFile(file, 'client', 'lan', vi.fn())
    expect(result).toEqual({ channel: 'lan', path: 'download/sample.txt' })
    expect(transferPrepare).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'lan', origin: 'https://center.example' }),
    )
    expect(transferUpload).not.toHaveBeenCalled()
    expect(transferSend).not.toHaveBeenCalled()
  })

  it('lan：地址不可达时直接报原因，不自动回落中转', async () => {
    const file = setup()
    transferPrepare.mockResolvedValue({
      mode: 'lan',
      urls: ['http://192.168.1.2:1234/receive'],
      token: 'ticket',
      maxBytes: null,
    })
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network')))
    await expect(transferFile(file, 'client', 'lan', vi.fn())).rejects.toThrow(/不可达/)
    expect(transferUpload).not.toHaveBeenCalled()
  })

  it('lan：公网地址不探测，直接报「不是私网地址」', async () => {
    const file = setup()
    transferPrepare.mockResolvedValue({
      mode: 'lan',
      urls: ['http://example.com/receive'],
      token: 'ticket',
      maxBytes: null,
    })
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    await expect(transferFile(file, 'client', 'lan', vi.fn())).rejects.toThrow(/不是私网/)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(transferUpload).not.toHaveBeenCalled()
  })

  it('lan：旧客户端不支持时明确报原因，不回落中转', async () => {
    const file = setup()
    transferPrepare.mockRejectedValue(new ApiError('E_UNSUPPORTED', 501))
    await expect(transferFile(file, 'client', 'lan', vi.fn())).rejects.toThrow(/不支持局域网直传/)
    expect(transferUpload).not.toHaveBeenCalled()
  })

  it('lan：客户端关闭文件传输时给出闸门原因', async () => {
    const file = setup()
    transferPrepare.mockRejectedValue(new ApiError('E_REMOTE_DISABLED', 409))
    await expect(transferFile(file, 'client', 'lan', vi.fn())).rejects.toThrow(/已关闭文件传输/)
    expect(transferUpload).not.toHaveBeenCalled()
  })
})
