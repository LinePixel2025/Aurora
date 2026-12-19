/**
 * `center_send_file` 的上传实现（docs/12 §5）：`POST /api/ingest/files`，
 * 客户端令牌鉴权（`Authorization: Bearer` + `X-Client-Id`），流式读文件。
 *
 * v1 明确**不走代理**（`advanced.proxy` 对本通道无效）—— Center 地址是用户
 * 显式配置的可信目标，与 LLM 出网不同源；docs/12 §11 已注明。
 */
import { createReadStream, promises as fs } from 'node:fs'
import { Readable, Transform } from 'node:stream'
import { httpBaseUrlOf } from './client-login.js'

export interface UploadOptions {
  /** Center 公网基址（与 WS 同源；http(s)/ws(s) 均可，必须保留反代子路径） */
  serverUrl: string
  token: string
  clientId: string
  path: string
  note?: string
  fetchImpl?: typeof fetch
  /** 中断信号：用户取消在途上传时 abort（上传不落临时文件，无需清理） */
  signal?: AbortSignal
  /** 上传进度（此前上传路径完全没有进度上报，本轮补齐） */
  onProgress?: (progress: { sentBytes: number; totalBytes: number; bytesPerSecond: number }) => void
}

export interface UploadResult {
  fileId: string
  name: string
  size: number
  url: string
}

export class CenterUploadError extends Error {
  constructor(
    message: string,
    public readonly code: 'E_NOT_CONFIGURED' | 'E_IO' | 'E_HTTP' | 'E_RESPONSE' | 'E_CANCELLED',
  ) {
    super(message)
  }
}

/** ws(s):// 与 http(s):// 统一折算成无 path 的 HTTP origin（局域网直传票据的源校验） */
export function httpOriginOf(serverUrl: string): string | undefined {
  try {
    const url = new URL(serverUrl)
    if (url.protocol === 'wss:') url.protocol = 'https:'
    else if (url.protocol === 'ws:') url.protocol = 'http:'
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    return url.origin
  } catch {
    return undefined
  }
}

export async function uploadFileToCenter(options: UploadOptions): Promise<UploadResult> {
  const base = httpBaseUrlOf(options.serverUrl)
  if (base === undefined || options.token === '' || options.clientId === '') {
    throw new CenterUploadError('Aurora Center 尚未配置（地址或登录凭据缺失）', 'E_NOT_CONFIGURED')
  }
  let stat
  try {
    stat = await fs.stat(options.path)
  } catch (error) {
    throw new CenterUploadError(`文件不可访问：${String(error)}`, 'E_IO')
  }
  const url = `${base}/api/ingest/files${options.note ? `?note=${encodeURIComponent(options.note)}` : ''}`
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  // 读流经一个计数 Transform：上传进度此前完全没有上报，本轮补齐。
  // 进度回调失败绝不影响上传本身（进度是锦上添花）。
  const startedAt = Date.now()
  let sentBytes = 0
  const counter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      sentBytes += chunk.length
      try {
        options.onProgress?.({
          sentBytes,
          totalBytes: stat.size,
          bytesPerSecond: sentBytes / Math.max((Date.now() - startedAt) / 1000, 0.1),
        })
      } catch {
        // 忽略：进度回调不该打断上传
      }
      callback(null, chunk)
    },
  })
  const fileStream = createReadStream(options.path).pipe(counter)
  let response: Response
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${options.token}`,
        'X-Client-Id': options.clientId,
        'X-File-Name': encodeURIComponent(basename(options.path)),
        'Content-Type': 'application/octet-stream',
      },
      // undici 需要 web 流；Node 的 fs 流经 Readable.toWeb 转换
      body: Readable.toWeb(fileStream) as unknown as NonNullable<RequestInit['body']>,
      duplex: 'half',
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    } as RequestInit)
  } catch (error) {
    // 取消 ≠ 失败
    if (options.signal?.aborted === true) {
      throw new CenterUploadError('上传已取消', 'E_CANCELLED')
    }
    throw new CenterUploadError(`上传请求失败：${String(error)}`, 'E_HTTP')
  }
  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new CenterUploadError(
      `Center 返回 ${response.status}${detail === '' ? '' : `：${detail.slice(0, 200)}`}`,
      'E_HTTP',
    )
  }
  try {
    const body = (await response.json()) as { fileId?: string; name?: string; size?: number }
    if (typeof body.fileId !== 'string' || body.fileId === '') {
      throw new CenterUploadError('Center 响应缺少 fileId', 'E_RESPONSE')
    }
    return {
      fileId: body.fileId,
      name: typeof body.name === 'string' ? body.name : basename(options.path),
      size: typeof body.size === 'number' ? body.size : stat.size,
      url: `${base}/api/files/${body.fileId}`,
    }
  } catch (error) {
    if (error instanceof CenterUploadError) throw error
    throw new CenterUploadError(`Center 响应解析失败：${String(error)}`, 'E_RESPONSE')
  }
}

function basename(path: string): string {
  const normalized = path.replaceAll('\\', '/')
  const name = normalized.slice(normalized.lastIndexOf('/') + 1)
  return name === '' ? 'file' : name
}
