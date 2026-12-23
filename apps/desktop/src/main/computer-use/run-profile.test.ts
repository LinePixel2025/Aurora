import {
  COMPUTER_USE_ALL_TOOL_NAMES,
  COMPUTER_USE_START_TOOL_NAME,
  COMPUTER_USE_TOOL_NAMES,
} from '@aurora/agent-core'
import { describe, expect, it } from 'vitest'
import {
  COMPUTER_USE_RUN_CONTEXT,
  COMPUTER_USE_UNAUTHORIZED_CONTEXT,
  composeRunProfiles,
  computerUseRunProfile,
} from './run-profile.js'

const base = { enabled: true, vision: true, authorized: false, eligible: true } as const

describe('Computer Use run profile', () => {
  it('总开关关闭时完全不介入', () => {
    expect(computerUseRunProfile({ ...base, enabled: false, authorized: true })).toBeUndefined()
  })

  it('非视觉模型隐藏整组工具（含 Agent 入口）', () => {
    const profile = computerUseRunProfile({ ...base, vision: false, authorized: true })
    expect(profile?.hiddenTools).toEqual(COMPUTER_USE_ALL_TOOL_NAMES)
  })

  it('不合格会话（自动化 / 自感知 / 子代理）隐藏整组工具（含入口）', () => {
    const profile = computerUseRunProfile({ ...base, eligible: false, authorized: false })
    expect(profile?.hiddenTools).toEqual(COMPUTER_USE_ALL_TOOL_NAMES)
  })

  it('未授权：只留 Agent 入口工具，并提示自行进入', () => {
    const profile = computerUseRunProfile(base)
    expect(profile?.hiddenTools).toEqual(COMPUTER_USE_TOOL_NAMES)
    expect(profile?.hiddenTools).not.toContain(COMPUTER_USE_START_TOOL_NAME)
    expect(profile?.runContext).toBe(COMPUTER_USE_UNAUTHORIZED_CONTEXT)
    expect(profile?.runContext).toContain('computer_start')
    // v39.1：进入后**同一次请求的下一轮**就可用，且不许与入口同轮批量
    expect(profile?.runContext).toContain('同一次请求的下一轮')
    expect(profile?.runContext).toContain('不要在同一轮')
    // v39.2：先讲清「什么任务该进 Computer Use」，避免把结构化工具能做的活也丢给桌面
    expect(profile?.runContext).toContain('必须点真实桌面')
  })

  it('已授权：动作工具 + 退出工具可见，入口摘掉，并注入退出约定', () => {
    const profile = computerUseRunProfile({ ...base, authorized: true })
    expect(profile?.hiddenTools).toEqual([COMPUTER_USE_START_TOOL_NAME])
    expect(profile?.runContext).toBe(COMPUTER_USE_RUN_CONTEXT)
    expect(profile?.runContext).toContain('computer_stop')
    // v39.1：批量执行 / 每步 next / 不逐动作等待
    expect(profile?.runContext).toContain('2–4 个动作')
    expect(profile?.runContext).toContain('`next`')
    expect(profile?.runContext).toContain('computer_wait')
    // v39.2：操作循环 / 定位优先级 / 失败先重看（防「一步一停」与「盲重试」回归）
    expect(profile?.runContext).toContain('截图验收')
    expect(profile?.runContext).toContain('computer_ui')
    expect(profile?.runContext).toContain('失败先重看')
    // 2026-11-07 修复：启动复用 / 漏填 next 的兜底 / 小控件放大截图
    expect(profile?.runContext).toContain('不要重复 launch')
    expect(profile?.runContext).toContain('漏填时系统会用下一条动作补上')
    expect(profile?.runContext).toContain('maxWidth')
    expect(profile?.runContext).toContain('显示器几何变化')
  })

  it('组合运行档：上下文拼接、hiddenTools 并集、allowedTools 交集', () => {
    const merged = composeRunProfiles(
      { persona: 'auto', allowedTools: ['a', 'b'], hiddenTools: ['x'] },
      { runContext: 'ctx', allowedTools: ['b', 'c'], hiddenTools: ['y'] },
      { hiddenTools: ['x', 'z'] },
    )
    expect(merged?.persona).toBe('auto')
    expect(merged?.runContext).toBe('ctx')
    expect(merged?.allowedTools).toEqual(['b'])
    expect(merged?.hiddenTools).toEqual(['x', 'y', 'z'])
  })

  it('组合运行档：hiddenToolGroups 并集、allowedToolGroups 交集、裁剪原因去重拼接', () => {
    const merged = composeRunProfiles(
      {
        allowedToolGroups: ['file', 'search', 'terminal'],
        hiddenToolGroups: ['computerUse'],
        toolTrimReason: '原因甲',
      },
      {
        allowedToolGroups: ['file', 'search', 'browser'],
        hiddenToolGroups: ['automation'],
        toolTrimReason: '原因乙',
      },
      { hiddenToolGroups: ['computerUse'], toolTrimReason: '原因甲' },
    )
    expect(merged?.allowedToolGroups).toEqual(['file', 'search'])
    expect(merged?.hiddenToolGroups).toEqual(['computerUse', 'automation'])
    expect(merged?.toolTrimReason).toBe('原因甲；原因乙')
  })
})
