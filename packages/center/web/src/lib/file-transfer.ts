/**
 * 网页端 / 鸿蒙 App 共用的传输编排（docs/12 §1 / §15.8）。
 *
 * **强制单模式**：调用方先选定 `relay` 或 `lan`，本模块只走选中的那条路，
 * 失败就把原因抛给界面，**绝不自动回落**。局域网失败的原因必须具体（客户端不支持 /
 * 没开文件传输 / 没有私网地址 / 地址不可达 / 上传未确认），否则用户无法判断该换模式
 * 还是修网络；中转失败则直接透传服务器 413 / 离线 / 超时原因。
 */
import type { CenterFileTransferMode } from '@aurora/shared'
import { ApiError, api } from './api'
import { formatBytes } from './format'

export type TransferPhase = 'detecting' | 'lan' | 'relay' | 'saving'

/** 传输失败的可读原因（调用方直接展示 message） */
export class TransferError extends Error {
  readonly code: string

  constructor(message: string, code = 'E_TRANSFER_FAILED') {
    super(message)
    this.name = 'TransferError'
    this.code = code
  }
}

interface LanOffer {
  urls: string[]
  token: string
}

/** 只接受私网 IPv4 + /receive 的直传地址（公网 / 其他路径一律不探测） */
function privateLanUrl(candidate: string): URL | undefined {
  try {
    const parsed = new URL(candidate)
    if (
      parsed.protocol !== 'http:' ||
      parsed.pathname !== '/receive' ||
      !/^(10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)$/.test(
        parsed.hostname,
      )
    ) {
      return undefined
    }
    return parsed
  } catch {
    return undefined
  }
}

async function findLanUrl(offer: LanOffer): Promise<string> {
  if (offer.urls.length === 0) {
    throw new TransferError(
      '局域网直传不可用：客户端没有可用的私网 IPv4 地址（可能未连接局域网）',
      'E_LAN_NO_ADDRESS',
    )
  }
  const valid = offer.urls.map(privateLanUrl).filter((url): url is URL => url !== undefined)
  if (valid.length === 0) {
    throw new TransferError(
      '局域网直传不可用：客户端返回的地址不是私网 /receive 地址',
      'E_LAN_BAD_URL',
    )
  }
  const controller = new AbortController()
  const timer = window.setTimeout(() => controller.abort(), 3000)
  try {
    const url = await Promise.any(
      valid.map(async (candidate) => {
        candidate.searchParams.set('token', offer.token)
        const response = await fetch(candidate, { signal: controller.signal, credentials: 'omit' })
        const data = (await response.json()) as { ready?: boolean }
        if (!response.ok || !data.ready) throw new Error('E_LAN_UNREACHABLE')
        return candidate.href
      }),
    )
    return url
  } catch {
    throw new TransferError(
      '局域网直传不可达：可能跨网段、被防火墙拦截，或浏览器禁止访问本地网络；请改选中转或检查网络',
      'E_LAN_UNREACHABLE',
    )
  } finally {
    window.clearTimeout(timer)
    controller.abort()
  }
}

function uploadLan(file: File, url: string, progress: (percent: number) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', url)
    // 局域网不限大小：总超时交给客户端 LanTransfer 的 6 小时兜底，浏览器侧不设硬超时。
    xhr.timeout = 0
    xhr.setRequestHeader('Content-Type', 'application/octet-stream')
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) {
        progress(Math.round((event.loaded / event.total) * 100))
      }
    }
    const failed = (message: string): void => reject(new TransferError(message, 'E_LAN_UPLOAD'))
    xhr.onerror = () => failed('局域网传输中断：请检查客户端是否仍在线、防火墙是否放行')
    xhr.ontimeout = () => failed('局域网传输超时：请重试')
    xhr.onabort = () => failed('局域网传输已取消')
    xhr.onload = () => {
      let data: { path?: unknown; error?: unknown; message?: unknown }
      try {
        data = JSON.parse(xhr.responseText) as typeof data
      } catch {
        failed('局域网传输未确认完成：客户端没有返回落盘结果，请检查下载目录后重试')
        return
      }
      if (xhr.status !== 200 || typeof data.path !== 'string') {
        const message =
          typeof data.message === 'string' && data.message !== ''
            ? data.message
            : typeof data.error === 'string' && data.error !== ''
              ? data.error
              : '局域网传输未确认完成：客户端没有回执落盘路径，请重试'
        failed(message)
        return
      }
      resolve(data.path)
    }
    xhr.send(file)
  })
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 中转准备的失败原因：服务器 413 已是人话，其余错误码翻成可行动的中文 */
function relayPrepareReason(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 413) return error.message
    switch (error.message) {
      case 'E_UNSUPPORTED':
        return '客户端不支持中转文件下发（请更新 Aurora 客户端）'
      case 'E_REMOTE_DISABLED':
        return '客户端已关闭文件传输（center.allowFileTransfer=false）'
      case 'E_CLIENT_OFFLINE':
        return '客户端当前离线，无法接收文件'
      case 'E_CLIENT_TIMEOUT':
        return '客户端未在时限内响应文件下发准备（可能离线或版本过旧）'
      default:
        return error.message
    }
  }
  return 'Center 中转准备失败：' + describe(error)
}

/** 局域网准备的失败原因：每种错误都要告诉用户「换模式还是修网络」 */
function lanPrepareReason(error: unknown): string {
  if (error instanceof ApiError) {
    switch (error.message) {
      case 'E_UNSUPPORTED':
        return '客户端版本不支持局域网直传（请更新 Aurora 客户端）'
      case 'E_REMOTE_DISABLED':
        return '客户端已关闭文件传输（center.allowFileTransfer=false）'
      case 'E_CLIENT_OFFLINE':
        return '客户端当前离线，无法建立局域网直传'
      case 'E_CLIENT_TIMEOUT':
        return '客户端未响应局域网协商（可能版本过旧或网络受限）'
      case 'E_BAD_ORIGIN':
      case 'E_ORIGIN_REQUIRED':
        return '局域网直传需要有效的 http(s) Origin'
      default:
        return '局域网直传准备失败：' + error.message
    }
  }
  return '局域网直传准备失败：' + describe(error)
}

/** 中转：准备（校验额度）→ 上传 → 下发并等客户端落盘回执 */
async function transferRelay(
  file: File,
  clientId: string,
  update: (phase: TransferPhase, percent: number) => void,
): Promise<{ path?: string; channel: 'relay' }> {
  update('detecting', 0)
  let prepared
  try {
    prepared = await api.transferPrepare({
      clientId,
      name: file.name,
      size: file.size,
      mode: 'relay',
    })
  } catch (error) {
    throw new TransferError(relayPrepareReason(error), 'E_RELAY_PREPARE')
  }
  if (prepared.mode !== 'relay') {
    throw new TransferError('Center 返回了不匹配的传输模式（预期中转）', 'E_RELAY_MODE')
  }
  if (file.size > prepared.maxBytes) {
    throw new TransferError(
      '文件 ' +
        formatBytes(file.size) +
        ' 超过 Center 中转上限 ' +
        formatBytes(prepared.maxBytes) +
        '；请改选局域网直传或压缩后重试',
      'E_RELAY_TOO_LARGE',
    )
  }
  update('relay', 0)
  let uploaded
  try {
    uploaded = await api.transferUpload(file, clientId, (percent) => update('relay', percent))
  } catch (error) {
    throw new TransferError(
      error instanceof ApiError ? error.message : 'Center 中转上传失败：' + describe(error),
      'E_RELAY_UPLOAD',
    )
  }
  update('saving', 100)
  try {
    const result = await api.transferSend(clientId, uploaded.fileId)
    return { ...result, channel: 'relay' }
  } catch (error) {
    throw new TransferError(
      error instanceof ApiError ? error.message : 'Center 中转下发失败：' + describe(error),
      'E_RELAY_SEND',
    )
  }
}

/** 局域网：准备凭据 → 探测私网地址 → 直传（不限大小） */
async function transferLan(
  file: File,
  clientId: string,
  update: (phase: TransferPhase, percent: number) => void,
): Promise<{ path: string; channel: 'lan' }> {
  update('detecting', 0)
  let prepared
  try {
    prepared = await api.transferPrepare({
      clientId,
      name: file.name,
      size: file.size,
      mode: 'lan',
      origin: window.location.origin,
    })
  } catch (error) {
    throw new TransferError(lanPrepareReason(error), 'E_LAN_PREPARE')
  }
  if (
    prepared.mode !== 'lan' ||
    !Array.isArray(prepared.urls) ||
    typeof prepared.token !== 'string'
  ) {
    throw new TransferError('客户端没有返回可用的局域网直传凭据', 'E_LAN_BAD_OFFER')
  }
  const url = await findLanUrl(prepared)
  update('lan', 0)
  const path = await uploadLan(file, url, (percent) => update('lan', percent))
  return { path, channel: 'lan' }
}

export async function transferFile(
  file: File,
  clientId: string,
  mode: CenterFileTransferMode,
  update: (phase: TransferPhase, percent: number) => void,
): Promise<{ path?: string; channel: 'lan' | 'relay' }> {
  return mode === 'lan'
    ? transferLan(file, clientId, update)
    : transferRelay(file, clientId, update)
}
