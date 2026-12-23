import { describe, expect, it } from 'vitest'
import { CLASSROOM_TOOL_TRIM_REASON, modeToolGroupProfile } from './mode-tool-groups.js'

describe('模式级工具组策略（docs/06 §5.4，阶段 3）', () => {
  it('ClassRoom Mode 摘除 Computer Use 组并给出原因', () => {
    const profile = modeToolGroupProfile('classroom')
    expect(profile?.hiddenToolGroups).toEqual(['computerUse'])
    expect(profile?.toolTrimReason).toBe(CLASSROOM_TOOL_TRIM_REASON)
    expect(profile?.toolTrimReason).toContain('切换到工作模式')
  })

  it('工作模式不按组额外裁剪（完整工具面）', () => {
    expect(modeToolGroupProfile('work')).toBeUndefined()
  })
})
