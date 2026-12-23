import { describe, expect, it } from 'vitest'
import { countTokensWithTiktoken, encodingNameForModel } from './token-count.js'

describe('桌面 token 计量端口', () => {
  it('按模型族选编码，未知模型回落 cl100k_base', () => {
    expect(encodingNameForModel('gpt-4o-mini')).toBe('o200k_base')
    expect(encodingNameForModel('o3-mini')).toBe('o200k_base')
    expect(encodingNameForModel('deepseek-chat')).toBe('cl100k_base')
    expect(encodingNameForModel()).toBe('cl100k_base')
  })

  it('真实 BPE 计数为空串返回 0，并随模型切换编码', () => {
    expect(countTokensWithTiktoken('')).toBe(0)
    expect(countTokensWithTiktoken('hello world', 'gpt-4o')).toBeGreaterThan(0)
    expect(countTokensWithTiktoken('你好，Aurora', 'deepseek-chat')).toBeGreaterThan(0)
  })
})
