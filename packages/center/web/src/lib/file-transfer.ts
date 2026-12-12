import { api } from './api'
import { command, nextRequestId } from './socket'

export type TransferPhase = 'detecting' | 'lan' | 'relay' | 'saving'

interface LanOffer {
  urls: string[]
  token: string
}

async function findLanUrl(offer: LanOffer): Promise<string | undefined> {
  const controller = new AbortController()
  const timer = window.setTimeout(() => controller.abort(), 3000)
  try {
    return await Promise.any(
      offer.urls.map(async (candidate) => {
        const parsed = new URL(candidate)
        if (
          parsed.protocol !== 'http:' ||
          parsed.pathname !== '/receive' ||
          !/^(10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)$/.test(
            parsed.hostname,
          )
        ) {
          throw new Error('E_BAD_LAN_URL')
        }
        parsed.searchParams.set('token', offer.token)
        const response = await fetch(parsed, { signal: controller.signal, credentials: 'omit' })
        const data = (await response.json()) as { ready?: boolean }
        if (!response.ok || !data.ready) throw new Error('E_LAN_UNREACHABLE')
        return parsed.href
      }),
    )
  } catch {
    return undefined
  } finally {
    window.clearTimeout(timer)
    controller.abort()
  }
}

function uploadLan(file: File, url: string, progress: (percent: number) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', url)
    xhr.timeout = 10 * 60_000
    xhr.setRequestHeader('Content-Type', 'application/octet-stream')
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) progress(Math.round((event.loaded / event.total) * 100))
    }
    const failed = (): void => reject(new Error('局域网传输未确认完成，请检查客户端下载目录后重试'))
    xhr.onerror = failed
    xhr.ontimeout = failed
    xhr.onabort = failed
    xhr.onload = () => {
      try {
        const data = JSON.parse(xhr.responseText) as { path?: string }
        if (xhr.status !== 200 || typeof data.path !== 'string') {
          failed()
          return
        }
        resolve(data.path)
      } catch {
        failed()
      }
    }
    xhr.send(file)
  })
}

export async function transferFile(
  file: File,
  clientId: string,
  update: (phase: TransferPhase, percent: number) => void,
): Promise<{ path?: string; channel: 'lan' | 'relay' }> {
  update('detecting', 0)
  let offer: LanOffer | undefined
  try {
    offer = await command<LanOffer>(
      {
        type: 'file.prepare',
        requestId: nextRequestId(),
        clientId,
        name: file.name,
        size: file.size,
        origin: window.location.origin,
      },
      5000,
    )
  } catch {
    // Older clients and unreachable LAN peers use Center relay.
  }
  const url = offer && Array.isArray(offer.urls) ? await findLanUrl(offer) : undefined
  if (url) {
    update('lan', 0)
    const path = await uploadLan(file, url, (percent) => update('lan', percent))
    return { path, channel: 'lan' }
  }
  update('relay', 0)
  const uploaded = await api.uploadFile(file, clientId)
  update('saving', 100)
  const result = await command<{ path?: string }>(
    {
      type: 'file.send',
      requestId: nextRequestId(),
      clientId,
      fileId: uploaded.fileId,
    },
    9 * 60_000,
  )
  return { ...result, channel: 'relay' }
}
