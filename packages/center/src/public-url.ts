import { centerHttpUrl, centerPublicBasePath, normalizeCenterBaseUrl } from '@aurora/shared'

/**
 * Center 对外地址的唯一构造口径。
 *
 * 后端路由仍按内部根路径 `/api/*` 处理；反向代理可以剥掉公网子路径后再转发。
 * 这里只负责两件事：向响应 / Web 注入公网前缀，以及为未配置的本地开发保留 `/` 行为。
 */
export interface CenterPublicUrl {
  /** 规范化后的绝对公网基址；未配置时为空，由请求与服务内部默认值兜底。 */
  readonly baseUrl?: string
  /** 浏览器使用的目录前缀，根部署 `/`，子路径部署 `/center/`。 */
  readonly basePath: string
  /** Center 自己的相对路径 → 对外 URL；配置公网基址时生成绝对地址。 */
  url(relativePath: string): string
  /** 相对网页入口的 hash 地址，例如 `#/device?code=...`。 */
  webUrl(hashPath: string): string
  /** 在 index.html 的 head 内注入 Web 运行期基址。 */
  injectIndex(html: string): string
}

export function createCenterPublicUrl(rawBaseUrl?: string): CenterPublicUrl {
  const raw = rawBaseUrl?.trim() ?? ''
  const baseUrl = raw === '' ? undefined : normalizeCenterBaseUrl(raw)
  if (raw !== '' && baseUrl === undefined) {
    throw new Error(`AURORA_CENTER_PUBLIC_BASE_URL 不是合法的 http(s) 地址：${raw}`)
  }
  const basePath = baseUrl === undefined ? '/' : (centerPublicBasePath(baseUrl) ?? '/')
  const webRoot = baseUrl === undefined ? '/' : `${baseUrl}/`
  return {
    ...(baseUrl === undefined ? {} : { baseUrl }),
    basePath,
    url(relativePath) {
      if (baseUrl !== undefined) return centerHttpUrl(baseUrl, relativePath) as string
      const relative = relativePath.replace(/^\/+/, '')
      return relative === '' ? '/' : `/${relative}`
    },
    webUrl(hashPath) {
      const hash = hashPath.startsWith('#') ? hashPath : `#${hashPath}`
      return `${webRoot}${hash}`
    },
    injectIndex(html) {
      const value = JSON.stringify(basePath).replace(/</g, '\\u003c')
      const script = `<script>window.__AURORA_CENTER_BASE__=${value};</script>`
      return /<\/head>/i.test(html)
        ? html.replace(/<\/head>/i, `    ${script}\n  </head>`)
        : `${script}${html}`
    },
  }
}
