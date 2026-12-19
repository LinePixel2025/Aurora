import { describe, expect, it } from 'vitest'
import {
  centerHttpUrl,
  centerPublicBasePath,
  centerWebSocketUrl,
  normalizeCenterBaseUrl,
} from './url.js'

describe('Center 公网地址工具', () => {
  it('保留子路径并把 HTTP / WS 协议规范化', () => {
    expect(normalizeCenterBaseUrl('https://center.example/center/')).toBe(
      'https://center.example/center',
    )
    expect(normalizeCenterBaseUrl('wss://center.example/sub/?x=1#hash')).toBe(
      'https://center.example/sub',
    )
    expect(normalizeCenterBaseUrl('http://center.example:8787')).toBe('http://center.example:8787')
    expect(normalizeCenterBaseUrl('ftp://center.example')).toBeUndefined()
    expect(normalizeCenterBaseUrl('不是地址')).toBeUndefined()
  })

  it('拼接 API 地址时不重置到站点根路径', () => {
    expect(centerHttpUrl('https://center.example/center', '/api/me?x=1')).toBe(
      'https://center.example/center/api/me?x=1',
    )
    expect(centerHttpUrl('https://center.example', 'api/me')).toBe('https://center.example/api/me')
  })

  it('从同一基址派生 wss，且保留路径前缀', () => {
    expect(centerWebSocketUrl('https://center.example/center/', '/api/client')).toBe(
      'wss://center.example/center/api/client',
    )
    expect(centerWebSocketUrl('http://center.example:8787/base', 'api/ws?token=x')).toBe(
      'ws://center.example:8787/base/api/ws?token=x',
    )
  })

  it('生成 Web 运行期目录前缀', () => {
    expect(centerPublicBasePath('https://center.example/center')).toBe('/center/')
    expect(centerPublicBasePath('https://center.example')).toBe('/')
  })
})
