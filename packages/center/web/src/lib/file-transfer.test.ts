import { afterEach, describe, expect, it, vi } from 'vitest'

const { command, uploadFile } = vi.hoisted(() => ({ command: vi.fn(), uploadFile: vi.fn() }))
vi.mock('./socket', () => ({ command, nextRequestId: () => 'request' }))
vi.mock('./api', () => ({ api: { uploadFile } }))
import { transferFile } from './file-transfer'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetAllMocks()
})

function setup(): File {
  vi.stubGlobal('window', {
    location: { origin: 'https://center.example' },
    setTimeout,
    clearTimeout,
  })
  uploadFile.mockResolvedValue({ fileId: 'file-id' })
  return { name: 'sample.txt', size: 5 } as File
}

describe('web file transfer routing', () => {
  it('uses relay when the client does not support LAN preparation', async () => {
    const file = setup()
    command
      .mockRejectedValueOnce(new Error('E_UNSUPPORTED'))
      .mockResolvedValueOnce({ path: 'saved' })
    const result = await transferFile(file, 'client', vi.fn())
    expect(result).toEqual({ channel: 'relay', path: 'saved' })
    expect(uploadFile).toHaveBeenCalledWith(file, 'client')
  })

  it('falls back on an unreachable private address', async () => {
    const file = setup()
    command
      .mockResolvedValueOnce({ urls: ['http://192.168.1.2:1234/receive'], token: 'ticket' })
      .mockResolvedValueOnce({ path: 'saved' })
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network')))
    expect((await transferFile(file, 'client', vi.fn())).channel).toBe('relay')
  })

  it('uses LAN and avoids relay after a confirmed probe', async () => {
    const file = setup()
    command.mockResolvedValueOnce({ urls: ['http://192.168.1.2:1234/receive'], token: 'ticket' })
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ready: true }) }),
    )
    vi.stubGlobal(
      'XMLHttpRequest',
      class {
        upload = {}
        status = 200
        responseText = JSON.stringify({ path: 'download/sample.txt' })
        onload = () => {}
        open() {}
        setRequestHeader() {}
        send() {
          this.onload()
        }
      },
    )
    expect(await transferFile(file, 'client', vi.fn())).toEqual({
      channel: 'lan',
      path: 'download/sample.txt',
    })
    expect(uploadFile).not.toHaveBeenCalled()
  })

  it('rejects public probe URLs and uses relay', async () => {
    const file = setup()
    command
      .mockResolvedValueOnce({ urls: ['http://example.com/receive'], token: 'ticket' })
      .mockResolvedValueOnce({ path: 'saved' })
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    await transferFile(file, 'client', vi.fn())
    expect(fetchMock).not.toHaveBeenCalled()
    expect(uploadFile).toHaveBeenCalled()
  })
})
