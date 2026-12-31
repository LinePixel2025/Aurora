import { describe, expect, it, vi } from 'vitest'
import { SessionBridge, toAskRequest, toConfirmRequest, type AgentLike } from './session-bridge.js'
import type { AgentEvent, Logger } from '@aurora/shared'
import type { AgentJob } from '@aurora/shared'
import type { JobStore } from '@aurora/agent-core'
import { configureJobResume, resetJobResumeState } from '../job-resume.js'

function makeAgent(): AgentLike & { events: AgentEvent[]; emit(event: AgentEvent): void } {
  const listeners = new Set<(event: AgentEvent) => void>()
  return {
    events: [],
    send: vi.fn(async (_request) => {
      return { requestId: 'req-from-agent' }
    }),
    abort: vi.fn(() => true),
    onEvent: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    emit(event: AgentEvent): void {
      for (const listener of listeners) listener(event)
    },
  }
}

const logger = { warn: () => {} } as unknown as Logger

describe('SessionBridge · 远程会话', () => {
  it('handleInput 走 agent.send（origin: center）并回 agentRequestId', async () => {
    const agent = makeAgent()
    const bridge = new SessionBridge({ agent, logger })
    const result = await bridge.handleInput({
      requestId: 'c-1',
      sessionId: 'center-abc',
      text: '帮我查一下',
    })
    expect(agent.send).toHaveBeenCalledWith({
      sessionId: 'center-abc',
      text: '帮我查一下',
      origin: 'center',
    })
    expect(result).toEqual({ ok: true, data: { agentRequestId: 'req-from-agent' } })
  })

  it('非 center- 前缀的会话拒绝（E_BAD_SESSION），绝不把本地会话暴露给远程', async () => {
    const agent = makeAgent()
    const bridge = new SessionBridge({ agent, logger })
    const result = await bridge.handleInput({ requestId: 'c-1', sessionId: 'quick', text: '你好' })
    expect(result.ok).toBe(false)
    expect(result.error).toBe('E_BAD_SESSION')
    expect(agent.send).not.toHaveBeenCalled()
  })

  it('handleAbort 转发 agent.abort；未在跑的请求回 E_NOT_RUNNING', () => {
    const agent = makeAgent()
    const bridge = new SessionBridge({ agent, logger })
    const ok = bridge.handleAbort({
      requestId: 'c-2',
      sessionId: 'center-x',
      agentRequestId: 'req-9',
    })
    expect(ok.ok).toBe(true)
    expect(agent.abort).toHaveBeenCalledWith('req-9')
    ;(agent.abort as ReturnType<typeof vi.fn>).mockReturnValue(false)
    const miss = bridge.handleAbort({
      requestId: 'c-3',
      sessionId: 'center-x',
      agentRequestId: 'req-10',
    })
    expect(miss.ok).toBe(false)
    expect(miss.error).toBe('E_NOT_RUNNING')
  })

  it('只转发 center- 前缀会话的事件；未绑定 emit 时事件丢弃', () => {
    const agent = makeAgent()
    const bridge = new SessionBridge({ agent, logger })
    const seen: unknown[] = []
    bridge.bindEmit((message) => seen.push(message))

    agent.emit({
      seq: 1,
      type: 'user-message',
      sessionId: 'quick',
      requestId: 'r',
      content: 'x',
      createdAt: 0,
    } as AgentEvent)
    agent.emit({
      seq: 2,
      type: 'user-message',
      sessionId: 'center-abc',
      requestId: 'r',
      content: 'y',
      createdAt: 0,
    } as AgentEvent)
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ type: 'session.event', sessionId: 'center-abc' })

    bridge.bindEmit(undefined)
    agent.emit({
      seq: 3,
      type: 'user-message',
      sessionId: 'center-abc',
      requestId: 'r',
      content: 'z',
      createdAt: 0,
    } as AgentEvent)
    expect(seen).toHaveLength(1)
  })
})

describe('SessionBridge · 远程图片附件（docs/12 §5，2026-10-18）', () => {
  function makeAttachmentBridge(overrides: {
    fetchAttachment?: (input: { fileId: string; name: string }) => Promise<string>
    prepareAttachments?: (
      paths: string[],
    ) => Promise<{ extraContext?: string; images: readonly string[] }>
  }) {
    const agent = makeAgent()
    const bridge = new SessionBridge({
      agent,
      logger,
      ...(overrides.fetchAttachment === undefined
        ? {}
        : { fetchAttachment: overrides.fetchAttachment }),
      ...(overrides.prepareAttachments === undefined
        ? {}
        : { prepareAttachments: overrides.prepareAttachments }),
    })
    return { agent, bridge }
  }

  it('成功：逐个下载 → 同一附件准备链 → agent.send 带 extraContext / images', async () => {
    const fetched: Array<{ fileId: string; name: string }> = []
    const preparedPaths: string[][] = []
    const { agent, bridge } = makeAttachmentBridge({
      fetchAttachment: async (input) => {
        fetched.push(input)
        return `C:\\userData\\center-attachments\\${input.fileId}.png`
      },
      prepareAttachments: async (paths) => {
        preparedPaths.push(paths)
        return { extraContext: '【附件】截图.png', images: [paths[0] as string] }
      },
    })
    const result = await bridge.handleInput({
      requestId: 'c-1',
      sessionId: 'center-abc',
      text: '看看这张图',
      attachments: [
        { fileId: 'f-1', name: 'a.png' },
        { fileId: 'f-2', name: 'b.png' },
      ],
    })
    expect(result).toEqual({ ok: true, data: { agentRequestId: 'req-from-agent' } })
    expect(fetched).toEqual([
      { fileId: 'f-1', name: 'a.png' },
      { fileId: 'f-2', name: 'b.png' },
    ])
    expect(preparedPaths).toEqual([
      [expect.stringContaining('f-1'), expect.stringContaining('f-2')],
    ])
    expect(agent.send).toHaveBeenCalledWith({
      sessionId: 'center-abc',
      text: '看看这张图',
      origin: 'center',
      extraContext: '【附件】截图.png',
      images: [expect.stringContaining('f-1')],
    })
  })

  it('下载失败：回 E_ATTACHMENT_FAILED 且不发送（不发半套附件）', async () => {
    const { agent, bridge } = makeAttachmentBridge({
      fetchAttachment: async () => {
        throw new Error('Center 返回 404')
      },
      prepareAttachments: async () => ({ images: [] }),
    })
    const result = await bridge.handleInput({
      requestId: 'c-1',
      sessionId: 'center-abc',
      text: '看图',
      attachments: [{ fileId: 'f-1', name: 'a.png' }],
    })
    expect(result).toEqual({ ok: false, error: 'E_ATTACHMENT_FAILED' })
    expect(agent.send).not.toHaveBeenCalled()
  })

  it('附件准备抛错同样按 E_ATTACHMENT_FAILED 处理（不发送）', async () => {
    const { agent, bridge } = makeAttachmentBridge({
      fetchAttachment: async () => 'C:\\tmp\\a.png',
      prepareAttachments: async () => {
        throw new Error('配置读取失败')
      },
    })
    const result = await bridge.handleInput({
      requestId: 'c-1',
      sessionId: 'center-abc',
      text: '看图',
      attachments: [{ fileId: 'f-1', name: 'a.png' }],
    })
    expect(result).toEqual({ ok: false, error: 'E_ATTACHMENT_FAILED' })
    expect(agent.send).not.toHaveBeenCalled()
  })

  it('超过 5 个附件：E_INVALID_ARGUMENT，不下载也不发送', async () => {
    const fetchAttachment = vi.fn(async () => 'C:\\tmp\\a.png')
    const { agent, bridge } = makeAttachmentBridge({
      fetchAttachment,
      prepareAttachments: async () => ({ images: [] }),
    })
    const result = await bridge.handleInput({
      requestId: 'c-1',
      sessionId: 'center-abc',
      text: '看图',
      attachments: Array.from({ length: 6 }, (_, index) => ({
        fileId: `f-${index}`,
        name: `${index}.png`,
      })),
    })
    expect(result).toEqual({ ok: false, error: 'E_INVALID_ARGUMENT' })
    expect(fetchAttachment).not.toHaveBeenCalled()
    expect(agent.send).not.toHaveBeenCalled()
  })

  it('未注入下载器 / 准备链：E_UNSUPPORTED（旧装配器兼容），不发送', async () => {
    const { agent, bridge } = makeAttachmentBridge({})
    const result = await bridge.handleInput({
      requestId: 'c-1',
      sessionId: 'center-abc',
      text: '看图',
      attachments: [{ fileId: 'f-1', name: 'a.png' }],
    })
    expect(result).toEqual({ ok: false, error: 'E_UNSUPPORTED' })
    expect(agent.send).not.toHaveBeenCalled()
  })

  it('附件条目形状非法：E_INVALID_ARGUMENT', async () => {
    const { agent, bridge } = makeAttachmentBridge({
      fetchAttachment: async () => 'C:\\tmp\\a.png',
      prepareAttachments: async () => ({ images: [] }),
    })
    const result = await bridge.handleInput({
      requestId: 'c-1',
      sessionId: 'center-abc',
      text: '看图',
      attachments: [{ fileId: '', name: 'a.png' }],
    })
    expect(result).toEqual({ ok: false, error: 'E_INVALID_ARGUMENT' })
    expect(agent.send).not.toHaveBeenCalled()
  })

  it('attachments 不是数组：E_INVALID_ARGUMENT（不崩溃、不发送）', async () => {
    const { agent, bridge } = makeAttachmentBridge({
      fetchAttachment: async () => 'C:\\tmp\\a.png',
      prepareAttachments: async () => ({ images: [] }),
    })
    const result = await bridge.handleInput({
      requestId: 'c-1',
      sessionId: 'center-abc',
      text: '看图',
      attachments: 'not-an-array' as unknown as Array<{ fileId: string; name: string }>,
    })
    expect(result).toEqual({ ok: false, error: 'E_INVALID_ARGUMENT' })
    expect(agent.send).not.toHaveBeenCalled()
  })

  it('纯图片消息（text 为空）允许发送；无附件且空文本仍拒绝', async () => {
    const { agent, bridge } = makeAttachmentBridge({
      fetchAttachment: async () => 'C:\\tmp\\a.png',
      prepareAttachments: async () => ({ images: ['C:\\tmp\\a.png'] }),
    })
    const sent = await bridge.handleInput({
      requestId: 'c-1',
      sessionId: 'center-abc',
      text: '',
      attachments: [{ fileId: 'f-1', name: 'a.png' }],
    })
    expect(sent.ok).toBe(true)
    expect(agent.send).toHaveBeenCalledTimes(1)

    const empty = await bridge.handleInput({
      requestId: 'c-2',
      sessionId: 'center-abc',
      text: '  ',
    })
    expect(empty).toEqual({ ok: false, error: 'E_INVALID_ARGUMENT' })
    expect(agent.send).toHaveBeenCalledTimes(1)
  })
})

describe('SessionBridge · 受限远程续跑（阶段 03 T03.6，docs/12 §6.6）', () => {
  const makeJob = (overrides: Partial<AgentJob> = {}): AgentJob => {
    const now = new Date().toISOString()
    return {
      id: 'job-1',
      sessionId: 'center-abc',
      status: 'paused',
      origin: 'center',
      text: '把课件归档',
      round: 1,
      maxRounds: 100,
      stepsDone: [],
      todos: [],
      cursor: { nextRound: 2 },
      budget: { usedTokens: 10 },
      pendingReason: 'max-rounds',
      createdAt: now,
      updatedAt: now,
      ...overrides,
    }
  }

  function makeResumeJobStore(jobs: AgentJob[]): JobStore {
    return {
      create: async (item) => item,
      get: async (id) => jobs.find((item) => item.id === id),
      list: async () => jobs,
      listResumable: async () => jobs.filter((item) => item.status === 'paused'),
      update: async (_id, patch) => ({ ...jobs[0], ...patch }) as AgentJob,
      flush: async () => {},
    }
  }

  it('远端续跑只走共用服务：成功回执带新的 agentRequestId / sessionId / jobId；非 center- 会话拒绝', async () => {
    // 这里用的是登记好的共用服务依赖（生产装配里由 registerIpc 登记同一份 deps）。
    resetJobResumeState()
    try {
      const agent = makeAgent()
      const bridge = new SessionBridge({ agent, logger })
      const forwarded: unknown[] = []
      configureJobResume({
        agent: {
          send: async (request) => {
            forwarded.push(request)
            return { requestId: 'req-resume-1' }
          },
          isBusy: () => false,
        },
        jobs: makeResumeJobStore([makeJob()]),
        logger,
      })
      const ok = await bridge.handleResumeJob({
        requestId: 'web-req-1',
        sessionId: 'center-abc',
        jobId: 'job-1',
      })
      expect(ok).toEqual({
        ok: true,
        data: {
          agentRequestId: 'req-resume-1',
          sessionId: 'center-abc',
          jobId: 'job-1',
        },
      })
      expect(forwarded).toEqual([
        {
          sessionId: 'center-abc',
          text: '把课件归档',
          origin: 'center',
          resumeJobId: 'job-1',
        },
      ])

      const local = await bridge.handleResumeJob({
        requestId: 'web-req-2',
        sessionId: 'quick',
        jobId: 'job-1',
      })
      expect(local).toEqual({ ok: false, error: 'E_BAD_SESSION' })
      expect(forwarded).toHaveLength(1)
      expect(agent.send).not.toHaveBeenCalled()
    } finally {
      configureJobResume(undefined)
      resetJobResumeState()
    }
  })

  it('待核对任务 / 状态不符 / 归属不符映射成 E_JOB_STATE、E_INVALID_ARGUMENT，不启动', async () => {
    resetJobResumeState()
    const agent = makeAgent()
    const bridge = new SessionBridge({ agent, logger })
    const reconcile = makeJob({ id: 'job-r', pendingReason: 'needs-reconcile' })
    const otherSession = makeJob({ id: 'job-o', sessionId: 'center-other' })
    configureJobResume({
      agent: { send: (request) => agent.send(request as never), isBusy: () => false },
      jobs: makeResumeJobStore([reconcile, otherSession]),
      logger,
    })
    try {
      expect(
        await bridge.handleResumeJob({
          requestId: 'web-req-r',
          sessionId: 'center-abc',
          jobId: 'job-r',
        }),
      ).toEqual({ ok: false, error: 'E_JOB_STATE' })
      expect(
        await bridge.handleResumeJob({
          requestId: 'web-req-o',
          sessionId: 'center-abc',
          jobId: 'job-o',
        }),
      ).toEqual({ ok: false, error: 'E_INVALID_ARGUMENT' })
      expect(
        await bridge.handleResumeJob({
          requestId: 'web-req-m',
          sessionId: 'center-abc',
          jobId: 'job-missing',
        }),
      ).toEqual({ ok: false, error: 'E_NOT_FOUND' })
      expect(agent.send).not.toHaveBeenCalled()
    } finally {
      configureJobResume(undefined)
      resetJobResumeState()
    }
  })

  it('同一远端 requestId 重发：返回原 agentRequestId（replayed），不再次执行', async () => {
    resetJobResumeState()
    const agent = makeAgent()
    const bridge = new SessionBridge({ agent, logger })
    configureJobResume({
      agent: { send: (request) => agent.send(request as never), isBusy: () => false },
      jobs: makeResumeJobStore([makeJob()]),
      logger,
    })
    try {
      const first = await bridge.handleResumeJob({
        requestId: 'web-req-same',
        sessionId: 'center-abc',
        jobId: 'job-1',
      })
      const replay = await bridge.handleResumeJob({
        requestId: 'web-req-same',
        sessionId: 'center-abc',
        jobId: 'job-1',
      })
      expect(first.ok).toBe(true)
      expect(replay).toMatchObject({
        ok: true,
        data: { replayed: true, agentRequestId: 'req-from-agent' },
      })
      expect(agent.send).toHaveBeenCalledTimes(1)
    } finally {
      configureJobResume(undefined)
      resetJobResumeState()
    }
  })
})

describe('toConfirmRequest · 确认卡上行消息', () => {
  it('SensitiveToolRequest → ConfirmRequestPayload：补 createdAt，其余字段原样对齐', () => {
    const message = toConfirmRequest({
      confirmId: 'confirm-abc-1',
      toolName: 'run_command',
      input: { command: 'npm test', cwd: 'D:/repo' },
      sessionId: 'center-abc',
      expiresAt: '2026-09-27T00:01:00.000Z',
    })
    expect(message.type).toBe('confirm.request')
    expect(message.request).toMatchObject({
      confirmId: 'confirm-abc-1',
      sessionId: 'center-abc',
      toolName: 'run_command',
      input: { command: 'npm test', cwd: 'D:/repo' },
      expiresAt: '2026-09-27T00:01:00.000Z',
    })
    // createdAt 是发送时刻：合法的 ISO 时间戳即可
    expect(Number.isNaN(Date.parse(message.request.createdAt))).toBe(false)
  })
})

describe('toAskRequest · 提问上行消息（v0.3.3）', () => {
  it('AskUserRequest → ask.request：逐字段照搬，expiresAt 保持毫秒数（不是 ISO 串）', () => {
    const expiresAt = Date.now() + 180_000
    const message = toAskRequest({
      requestId: 'ask-abc-1',
      sessionId: 'center-abc',
      question: '把产物放哪个目录？',
      header: '目标目录',
      options: [{ label: 'dist' }, { label: 'out', description: '自定义' }],
      multiSelect: true,
      expiresAt,
    })
    expect(message.type).toBe('ask.request')
    expect(message.request).toEqual({
      requestId: 'ask-abc-1',
      sessionId: 'center-abc',
      question: '把产物放哪个目录？',
      header: '目标目录',
      options: [{ label: 'dist' }, { label: 'out', description: '自定义' }],
      multiSelect: true,
      expiresAt,
    })
  })

  it('可选字段缺省时不补 undefined 键（自由填写 / 无标题的卡片），且可 JSON 往返', () => {
    const message = toAskRequest({
      requestId: 'ask-abc-2',
      sessionId: 'center-abc',
      question: '继续吗？',
      multiSelect: false,
      expiresAt: 1_800_000_000_000,
    })
    expect(message.request).toEqual({
      requestId: 'ask-abc-2',
      sessionId: 'center-abc',
      question: '继续吗？',
      multiSelect: false,
      expiresAt: 1_800_000_000_000,
    })
    expect('header' in message.request).toBe(false)
    expect('options' in message.request).toBe(false)
    expect('allowCustom' in message.request).toBe(false)
    expect('questions' in message.request).toBe(false)
    expect(JSON.parse(JSON.stringify(message))).toEqual(message)
  })

  it('一次多问与 allowCustom 原样透传（网页端渲染分节卡 / 隐藏自由输入框靠它们）', () => {
    const message = toAskRequest({
      requestId: 'ask-abc-3',
      sessionId: 'center-abc',
      question: '第一问',
      multiSelect: false,
      allowCustom: false,
      questions: [
        { question: '第一问', multiSelect: false },
        { question: '第二问', header: '目录', multiSelect: true },
      ],
      expiresAt: 1_800_000_000_000,
    })
    expect(message.request).toEqual({
      requestId: 'ask-abc-3',
      sessionId: 'center-abc',
      question: '第一问',
      multiSelect: false,
      allowCustom: false,
      questions: [
        { question: '第一问', multiSelect: false },
        { question: '第二问', header: '目录', multiSelect: true },
      ],
      expiresAt: 1_800_000_000_000,
    })
  })
})
