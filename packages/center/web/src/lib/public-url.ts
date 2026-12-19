/**
 * Web 端公网基址。服务端启动时把 AURORA_CENTER_PUBLIC_BASE_URL 的 pathname
 * 注入 index.html；开发态没有注入时保持站点根路径。
 */
declare global {
  interface Window {
    __AURORA_CENTER_BASE__?: string
  }
}

export function normalizeWebBasePath(raw: string | undefined): string {
  const value = raw?.trim() ?? ''
  if (value === '' || !value.startsWith('/') || value.startsWith('//')) return '/'
  const path = value.replace(/\/+$/, '')
  return path === '' ? '/' : `${path}/`
}

export function centerUrl(relativePath: string, basePath?: string): string {
  const base =
    basePath ??
    (typeof window === 'undefined' ? '/' : normalizeWebBasePath(window.__AURORA_CENTER_BASE__))
  let relative = relativePath
  // 迁移期兼容旧网关对 bundle 文本的 `/api/` 前缀改写：若入参已被改成
  // `/center/api/...`，先剥掉一次，下面的拼接就不会产生 `/center/center`。
  const mounted = base === '/' ? '' : base.replace(/\/$/, '')
  if (mounted !== '' && (relative === mounted || relative.startsWith(`${mounted}/`))) {
    relative = relative.slice(mounted.length)
  }
  relative = relative.replace(/^\/+/, '')
  return relative === '' ? base : `${base}${relative}`
}

export function centerSocketUrl(relativePath: string, basePath?: string): string {
  const origin = typeof window === 'undefined' ? 'https://center.invalid' : window.location.origin
  const url = new URL(centerUrl(relativePath, basePath), origin)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  return url.toString()
}
