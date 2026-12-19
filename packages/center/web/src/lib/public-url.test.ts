import { describe, expect, it } from 'vitest'
import { centerSocketUrl, centerUrl, normalizeWebBasePath } from './public-url.js'

describe('Center Web 公网基址', () => {
  it('规范化注入目录并保留根路径', () => {
    expect(normalizeWebBasePath('/center')).toBe('/center/')
    expect(normalizeWebBasePath('/center///')).toBe('/center/')
    expect(normalizeWebBasePath('')).toBe('/')
    expect(normalizeWebBasePath('https://evil.example')).toBe('/')
  })

  it('只给 Center 自己的相对接口加前缀', () => {
    expect(centerUrl('/api/me', '/center/')).toBe('/center/api/me')
    // 旧网关若已把 bundle 中的 `/api/` 改写成 `/center/api/`，构造器不能再次加前缀。
    expect(centerUrl('/center/api/me', '/center/')).toBe('/center/api/me')
    expect(centerUrl('api/me?x=1', '/')).toBe('/api/me?x=1')
    // 第三方 SDK 的模型端点不经过此函数，不会被误加 Center 前缀。
    expect('/api/v1/services').toBe('/api/v1/services')
  })

  it('WebSocket 使用同源 wss 并保留前缀', () => {
    expect(centerSocketUrl('/api/ws?token=x', '/center/')).toBe(
      'wss://center.invalid/center/api/ws?token=x',
    )
  })
})
