import { describe, expect, it } from 'vitest'
import {
  BACKGROUND_PROMPT_MARKER_PREFIX,
  backgroundPromptMarker,
  hasBackgroundPromptMarker,
} from './backgroundPrompt.js'

describe('后台 LLM 请求标记', () => {
  it('所有 kind 共享统一前缀，空 kind 直接拒绝', () => {
    expect(backgroundPromptMarker('session-title')).toBe(
      `${BACKGROUND_PROMPT_MARKER_PREFIX}:session-title`,
    )
    expect(backgroundPromptMarker('future-background-task')).toContain(
      `${BACKGROUND_PROMPT_MARKER_PREFIX}:`,
    )
    expect(() => backgroundPromptMarker('   ')).toThrow('kind 不能为空')
  })

  it('只认带冒号的合法前缀，普通用户文本与非字符串不误判', () => {
    expect(hasBackgroundPromptMarker(backgroundPromptMarker('digest'))).toBe(true)
    expect(hasBackgroundPromptMarker('前言\nAURORA_BACKGROUND_REQUEST:title\n正文')).toBe(true)
    expect(hasBackgroundPromptMarker('AURORA_BACKGROUND_REQUEST')).toBe(false)
    expect(hasBackgroundPromptMarker('用户自己提到后台请求')).toBe(false)
    expect(hasBackgroundPromptMarker([{ type: 'text', text: '内容' }])).toBe(false)
  })
})
