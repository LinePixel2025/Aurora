import { describe, expect, it } from 'vitest'
import type { ClientStatus, JobSummary } from '@aurora/shared'
import { remoteResumeState } from './job-resume.js'

function job(overrides: Partial<JobSummary> = {}): JobSummary {
  const now = new Date().toISOString()
  return {
    id: 'job-1',
    sessionId: 'center-abc',
    status: 'paused',
    round: 1,
    maxRounds: 100,
    usedTokens: 10,
    pendingReason: 'max-rounds',
    stepCount: 2,
    updatedAt: now,
    ...overrides,
  }
}

function status(overrides: Partial<ClientStatus['center']> = {}): ClientStatus {
  return {
    mode: 'work',
    version: '0.9.6',
    platform: 'win32',
    agent: {
      permissionMode: 'confirm',
      tools: { enabled: true, files: true, search: true, open: true, terminal: true },
    },
    center: {
      allowRemoteSession: true,
      allowRemoteConfig: true,
      allowFileTransfer: true,
      resumeJob: true,
      ...overrides,
    },
    llm: { activeProviderId: 'p1', model: 'm', reasoningEffort: 'auto' },
  }
}

describe('remoteResumeState · 远程续跑按钮可用性（阶段 03 T03.6）', () => {
  it('对端声明支持 + 任务 paused 且非待核对 + 在线：可续跑、无提示', () => {
    expect(remoteResumeState({ job: job(), status: status(), online: true })).toEqual({
      canResume: true,
      hint: '',
    })
  })

  it('旧客户端缺省无 resumeJob 能力位：不显示按钮，提示回桌面 / 升级', () => {
    const legacy = status()
    delete legacy.center.resumeJob
    const state = remoteResumeState({ job: job(), status: legacy, online: true })
    expect(state.canResume).toBe(false)
    expect(state.hint).toContain('桌面')
    // 还没收到状态快照（旧网页 / 连接初期）：同样按无能力处理
    expect(remoteResumeState({ job: job(), status: null, online: true }).canResume).toBe(false)
  })

  it('待核对（needs-reconcile）：不显示按钮，提示回桌面核对', () => {
    const state = remoteResumeState({
      job: job({ pendingReason: 'needs-reconcile' }),
      status: status(),
      online: true,
    })
    expect(state.canResume).toBe(false)
    expect(state.hint).toContain('核对')
    expect(state.hint).toContain('桌面')
  })

  it('断线（online=false）：不显示按钮，提示回桌面继续', () => {
    const state = remoteResumeState({ job: job(), status: status(), online: false })
    expect(state.canResume).toBe(false)
    expect(state.hint).toContain('离线')
    expect(state.hint).toContain('桌面')
  })

  it('关闭远程会话（allowRemoteSession=false）：不可续跑并提示', () => {
    const state = remoteResumeState({
      job: job(),
      status: status({ allowRemoteSession: false }),
      online: true,
    })
    expect(state.canResume).toBe(false)
    expect(state.hint).toContain('远程会话')
  })

  it('非 paused（running / done / aborted / error）：不显示续跑按钮', () => {
    for (const jobStatus of ['running', 'done', 'aborted', 'error'] as const) {
      const state = remoteResumeState({
        job: job({ status: jobStatus }),
        status: status(),
        online: true,
      })
      expect(state.canResume).toBe(false)
      expect(state.hint).not.toBe('')
    }
  })
})
