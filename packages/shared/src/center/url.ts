/**
 * Aurora Center 公网地址工具（纯字符串 / WHATWG URL，无 Node / DOM 依赖）。
 *
 * Center 可以挂在独立域名根路径，也可以挂在反向代理子路径（例如 `/center`）。
 * 客户端配置保存的是**带路径的公网基址**；后续拼 API / WebSocket 时必须保留这段
 * pathname，不能用 `new URL('/api/...', base)` 把它重置成站点根路径。
 */

/**
 * 规范化 Center 基址：ws(s) 折算为 http(s)，去查询串、hash 与末尾斜杠。
 *
 * 返回值始终是可作为字符串前缀使用的 http(s) 基址：根部署得到
 * `https://host[:port]`，子路径部署得到 `https://host[:port]/center`。
 */
export function normalizeCenterBaseUrl(serverUrl: string): string | undefined {
  const raw = serverUrl.trim()
  if (raw === '') return undefined
  try {
    const url = new URL(raw)
    if (url.protocol === 'ws:') url.protocol = 'http:'
    else if (url.protocol === 'wss:') url.protocol = 'https:'
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    url.search = ''
    url.hash = ''
    const path = url.pathname.replace(/^\/+/, '/').replace(/\/+$/, '')
    url.pathname = path === '' ? '/' : path
    return url.toString().replace(/\/+$/, '')
  } catch {
    return undefined
  }
}

/**
 * 把 Center 自己的相对路径拼到带子路径的基址后。
 *
 * `relativePath` 的查询串原样保留；开头的 `/` 会被移除，语义是“挂在 Center 基址下”，
 * 不是“站点根路径”。因此 `('https://host/center', '/api/me')` 得到
 * `https://host/center/api/me`。
 */
export function centerHttpUrl(serverUrl: string, relativePath: string): string | undefined {
  const base = normalizeCenterBaseUrl(serverUrl)
  if (base === undefined) return undefined
  const relative = relativePath.replace(/^\/+/, '')
  return relative === '' ? base : `${base}/${relative}`
}

/** 从客户端配置基址派生 WebSocket URL；https / wss 一律得到 wss。 */
export function centerWebSocketUrl(serverUrl: string, relativePath: string): string | undefined {
  const httpUrl = centerHttpUrl(serverUrl, relativePath)
  if (httpUrl === undefined) return undefined
  const url = new URL(httpUrl)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  return url.toString()
}

/**
 * 公网基址对应的网页目录：根部署为 `/`，子路径部署为 `/center/`。
 * 供服务端向 Web 注入运行期 API / WebSocket 基址。
 */
export function centerPublicBasePath(serverUrl: string): string | undefined {
  const base = normalizeCenterBaseUrl(serverUrl)
  if (base === undefined) return undefined
  const pathname = new URL(base).pathname.replace(/\/+$/, '')
  return pathname === '' ? '/' : `${pathname}/`
}
