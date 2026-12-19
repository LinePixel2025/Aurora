import { describe, expect, it } from 'vitest'
import { createCenterPublicUrl } from './public-url.js'

describe('Center 公网地址构造器', () => {
  it('子路径部署生成带前缀的 API 与网页地址', () => {
    const urls = createCenterPublicUrl('https://120.24.223.65/center/')
    expect(urls.basePath).toBe('/center/')
    expect(urls.url('/api/me')).toBe('https://120.24.223.65/center/api/me')
    expect(urls.webUrl('#/device?code=AB12')).toBe(
      'https://120.24.223.65/center/#/device?code=AB12',
    )
  })

  it('未配置时保持根路径开发 / 直连行为', () => {
    const urls = createCenterPublicUrl()
    expect(urls.baseUrl).toBeUndefined()
    expect(urls.basePath).toBe('/')
    expect(urls.url('/api/me')).toBe('/api/me')
    expect(urls.webUrl('#/login')).toBe('/#/login')
  })

  it('向 index.html 注入运行期基址且不要求重新构建前端', () => {
    const urls = createCenterPublicUrl('wss://center.example/sub/')
    const html = '<html><head><title>x</title></head><body></body></html>'
    expect(urls.injectIndex(html)).toContain(
      '<script>window.__AURORA_CENTER_BASE__="/sub/";</script>',
    )
  })

  it('非法配置在启动时明确失败', () => {
    expect(() => createCenterPublicUrl('ftp://center.example')).toThrow(
      'AURORA_CENTER_PUBLIC_BASE_URL',
    )
  })
})
