import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CenterConnector,
  SERVER_PING_TIMEOUT_MS,
  backoffDelayMs,
  wsUrlOf,
  type CenterConfig,
  type CenterConnectorDeps,
  type WsLike,
} from './connector.js'
import type { Logger, ModeId } from '@aurora/shared'

/** 可脚本化的假 socket：测试里手动触发 open/message/close */
class FakeSocket implements WsLike {
  readonly sent: string[] = []
  private readonly listeners = new Map<string, Array<(...args: unknown[]) => void>>()
  closed = false

  on(event: string, listener: (...args: unknown[]) => void): void {
    const list = this.listeners.get(event) ?? []
    list.push(listener)
    this.listeners.set(event, list)
  }

  emit(event: string, ...args: unknown[]): void {
    for (const listener of this.listeners.get(event) ?? []) listener(...args)
  }

  send(data: string): void {
    if (this.closed) throw new Error('socket closed')
    this.sent.push(data)
  }

  close(): void {
    this.closed = true
    this.emit('close')
  }

  lastMessage(): Record<string, unknown> {
    return JSON.parse(this.sent[this.sent.length - 1] as string) as Record<string, unknown>
  }
}

interface Harness {
  connector: CenterConnector
  sockets: FakeSocket[]
  lastSocket(): FakeSocket
  config: CenterConfig
  deps: CenterConnectorDeps
  mode: ModeId
}

function makeConnector(overrides?: Partial<CenterConfig>): Harness {
  const config: CenterConfig = {
    enabled: true,
    serverUrl: 'ws://center.example.com',
    token: 'ac-token',
    clientId: 'client-1',
    displayName: '测试机',
    allowRemoteSession: true,
    allowRemoteConfig: true,
    allowFileTransfer: true,
    ...overrides,
  }
  let mode: ModeId = 'work'
  const sockets: FakeSocket[] = []
  const deps: CenterConnectorDeps = {
    logger: {
      info: () => {},
      warn: () => {},
      error: () => {},
      debug: () => {},
    } as unknown as Logger,
    config: () => config,
    statusSnapshot: () => ({
      mode,
      version: '0.1.6',
      platform: 'win32',
      agent: {
        permissionMode: 'confirm',
        tools: { enabled: true, files: true, search: true, open: true, terminal: true },
      },
      center: {
        allowRemoteSession: config.allowRemoteSession,
        allowRemoteConfig: config.allowRemoteConfig,
        allowFileTransfer: config.allowFileTransfer,
      },
      llm: { activeProviderId: 'p1', model: 'gpt-x', reasoningEffort: 'auto' },
    }),
    version: '0.1.6',
    platform: 'win32',
    hostname: () => 'TEST-PC',
    wsFactory: (url, options) => {
      void url
      void options
      const socket = new FakeSocket()
      sockets.push(socket)
      return socket
    },
    applyRemotePatch: async () => undefined,
    getRedactedConfig: () => ({ center: { tokenEnc: '***' } }),
    switchMode: async (next) => {
      mode = next
      return undefined
    },
    sessionHandler: {
      handleInput: async (message) => ({
        ok: true,
        data: { agentRequestId: `req-${message.requestId}` },
      }),
      handleAbort: () => ({ ok: true }),
    },
  }
  const connector = new CenterConnector(deps)
  return {
    connector,
    sockets,
    lastSocket: () => sockets[sockets.length - 1] as FakeSocket,
    config,
    deps,
    mode,
  }
}

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('CenterConnector · 连接状态机', () => {
  it('心跳看门狗：长时间收不到服务器 ping 时主动断开重连（半开连接不等 TCP 超时）', () => {
    const harness = makeConnector()
    harness.connector.start()
    vi.advanceTimersByTime(1)
    const socket = harness.lastSocket()
    socket.emit('open')
    expect(harness.connector.connectionState().state).toBe('connected')

    // 服务器每 15s 发一次 ping：喂一次 pong 之后，在看门狗超时线以内必须仍是 connected
    socket.emit('message', JSON.stringify({ type: 'ping' }))
    expect(socket.lastMessage()).toMatchObject({ type: 'pong' })
    vi.advanceTimersByTime(SERVER_PING_TIMEOUT_MS - 5_000)
    expect(harness.connector.connectionState().state).toBe('connected')

    // 推进到恰好越过超时线的那一刻（5s 一轮检查 → 下一次检查即判死）：
    // 这一步不能跨过退避时长，否则同一批定时器里连重连都跑完了，读到的就是 connecting 而不是 error
    vi.advanceTimersByTime(10_000)
    expect(harness.connector.connectionState().state).toBe('error')
    expect(socket.closed).toBe(true)

    // 退避后自动重连（1s ±20% 抖动 → 放宽到 1.5s）
    vi.advanceTimersByTime(1500)
    expect(harness.sockets.length).toBe(2)
  })

  it('start → 连接 → open 后发 hello + status；hello 携带 clientId 与能力位', () => {
    const harness = makeConnector()
    harness.connector.start()
    expect(harness.connector.connectionState().state).toBe('connecting')
    vi.advanceTimersByTime(1)
    const socket = harness.lastSocket()
    socket.emit('open')
    expect(harness.connector.connectionState().state).toBe('connected')
    const hello = JSON.parse(socket.sent[0] as string)
    expect(hello.type).toBe('hello')
    expect(hello.hello.clientId).toBe('client-1')
    expect(hello.hello.name).toBe('测试机')
    expect(hello.hello.capabilities).toEqual({
      session: true,
      remoteConfig: true,
      fileTransfer: true,
      // 2026-10-18：本端支持远程图片附件（docs/12 §5）
      inputAttachments: true,
      projectManagement: true,
      // 阶段 03 T03.6：本端支持受限远程续跑（docs/12 §6.6）
      resumeJob: true,
    })
    expect(JSON.parse(socket.sent[1] as string).type).toBe('status')
  })

  it('未配置地址 / 令牌时进入 error 且不发起连接', () => {
    const harness = makeConnector({ token: '' })
    harness.connector.start()
    expect(harness.connector.connectionState().state).toBe('error')
    expect(harness.connector.connectionState().lastError).toContain('尚未配置')
    expect(harness.sockets).toHaveLength(0)
  })

  it('断开后指数退避重连；配置签名变化触发立即重连', () => {
    const harness = makeConnector()
    harness.connector.start()
    vi.advanceTimersByTime(1)
    const first = harness.lastSocket()
    first.emit('open')
    first.emit('close')
    expect(harness.connector.connectionState().state).toBe('error')
    // 退避后重连（第一次断开 attempt=0 → 1s ±20% 抖动，因此这里放宽到 1.5s）
    vi.advanceTimersByTime(1500)
    expect(harness.sockets.length).toBe(2)

    // 改 serverUrl → 签名变化 → 立即重连（teardown + 新连接）
    harness.config.serverUrl = 'ws://other.example.com'
    harness.connector.onConfigChanged()
    vi.advanceTimersByTime(1)
    expect(harness.sockets.length).toBe(3)
  })

  it('enabled=false 时 stop：状态回到 disabled，不再重连', () => {
    const harness = makeConnector()
    harness.connector.start()
    vi.advanceTimersByTime(1)
    const socket = harness.lastSocket()
    harness.config.enabled = false
    harness.connector.onConfigChanged()
    expect(harness.connector.connectionState().state).toBe('disabled')
    expect(socket.closed).toBe(true)
    const count = harness.sockets.length
    vi.advanceTimersByTime(60_000)
    expect(harness.sockets.length).toBe(count)
  })

  /**
   * P1-04 回归：设置页「关掉 Center → 再打开」必须重建连。
   * 修复前 `onConfigChanged` 的 `enabled=false` 分支调 `stop()`（置 `stopped=true`），
   * 而 `stopped` 没有任何复位路径 —— 再次启用时第一行守卫直接 return，
   * 连接器永远停在 disabled，只有重启应用能恢复。
   */
  it('disable → enable：连接器重建连（不再停在 disabled 直到重启）', () => {
    const harness = makeConnector()
    harness.connector.start()
    vi.advanceTimersByTime(1)
    const first = harness.lastSocket()
    first.emit('open')
    expect(harness.connector.connectionState().state).toBe('connected')

    // 用户在设置页关闭 Aurora Center
    harness.config.enabled = false
    harness.connector.onConfigChanged()
    expect(harness.connector.connectionState().state).toBe('disabled')
    expect(first.closed).toBe(true)
    const countAfterDisable = harness.sockets.length

    // 再次启用：可逆暂停 → 走既有重建路径（scheduleConnect → 新 socket）
    harness.config.enabled = true
    harness.connector.onConfigChanged()
    expect(harness.connector.connectionState().state).toBe('connecting')
    vi.advanceTimersByTime(1)
    expect(harness.sockets.length).toBe(countAfterDisable + 1)
    const second = harness.lastSocket()
    second.emit('open')
    expect(harness.connector.connectionState().state).toBe('connected')
    // 重建连后照常发 hello（新连接不是半截状态）
    expect(JSON.parse(second.sent[0] as string).type).toBe('hello')
  })

  /**
   * 与上条成对：`dispose()` 是应用退出路径（`index.ts` 的 shutdown），
   * 仍必须**不可逆** —— 置 `stopped` 之后即便配置再变也不许重连。
   */
  it('dispose() 不可逆：之后 onConfigChanged 不再重连（stopped 保留给停机）', () => {
    const harness = makeConnector()
    harness.connector.start()
    vi.advanceTimersByTime(1)
    harness.lastSocket().emit('open')

    harness.connector.dispose()
    expect(harness.connector.connectionState().state).toBe('disabled')
    const count = harness.sockets.length

    // 配置再变（含 enabled=true）也不该复活
    harness.config.enabled = true
    harness.connector.onConfigChanged()
    vi.advanceTimersByTime(60_000)
    expect(harness.sockets.length).toBe(count)
    expect(harness.connector.connectionState().state).toBe('disabled')
  })

  it('wsUrlOf：ws(s)/http(s) 都折算成 /api/client 的 WS 地址', () => {
    expect(wsUrlOf('ws://center:8787')).toBe('ws://center:8787/api/client')
    expect(wsUrlOf('https://center.example.com/')).toBe('wss://center.example.com/api/client')
    expect(wsUrlOf('https://center.example.com/center/')).toBe(
      'wss://center.example.com/center/api/client',
    )
    expect(wsUrlOf('http://10.0.0.2:8787')).toBe('ws://10.0.0.2:8787/api/client')
    expect(wsUrlOf('not-a-url')).toBeUndefined()
  })

  it('backoffDelayMs：1s 起步、指数、5s 封顶，叠 ±20% 抖动（断言区间）', () => {
    // 退避上限 2026-09-29 从 30s 收到 5s：Center 重启 / 网络闪断后设备重新上线最快化。
    // 抖动让同一 attempt 的两次调用不再相等，因此这里断言的是区间而不是精确值。
    expect(backoffDelayMs(0)).toBeGreaterThanOrEqual(800)
    expect(backoffDelayMs(0)).toBeLessThanOrEqual(1200)
    expect(backoffDelayMs(1)).toBeGreaterThanOrEqual(1600)
    expect(backoffDelayMs(1)).toBeLessThanOrEqual(2400)
    expect(backoffDelayMs(2)).toBeGreaterThanOrEqual(3200)
    expect(backoffDelayMs(2)).toBeLessThanOrEqual(4800)
    // 封顶后再大的 attempt 也停在 5s±20% 内，永不回到 30s
    for (const attempt of [3, 10, 40]) {
      expect(backoffDelayMs(attempt)).toBeLessThanOrEqual(6000)
      expect(backoffDelayMs(attempt)).toBeGreaterThanOrEqual(4000)
    }
    // 负数 / 0 起步一档：退避不会倒着走
    expect(backoffDelayMs(-3)).toBeGreaterThanOrEqual(800)
  })
})

describe('CenterConnector · 命令处理', () => {
  it('session.input：回执 agentRequestId；ping 回 pong', async () => {
    const harness = makeConnector()
    harness.connector.start()
    vi.advanceTimersByTime(1)
    const socket = harness.lastSocket()
    socket.emit('open')
    socket.emit(
      'message',
      JSON.stringify({
        type: 'cmd',
        cmd: { kind: 'session.input', requestId: 'c-1', sessionId: 'center-abc', text: '你好' },
      }),
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(socket.lastMessage()).toMatchObject({
      type: 'result',
      requestId: 'c-1',
      ok: true,
      data: { agentRequestId: 'req-c-1' },
    })
    socket.emit('message', JSON.stringify({ type: 'ping' }))
    expect(socket.lastMessage()).toEqual({ type: 'pong' })
  })

  it('session.input：attachments 原样透传给会话桥（docs/12 §5，2026-10-18）', async () => {
    const harness = makeConnector()
    const seen: unknown[] = []
    harness.deps.sessionHandler.handleInput = async (message) => {
      seen.push(message)
      return { ok: true, data: { agentRequestId: 'req-c-9' } }
    }
    harness.connector.start()
    vi.advanceTimersByTime(1)
    const socket = harness.lastSocket()
    socket.emit('open')
    socket.emit(
      'message',
      JSON.stringify({
        type: 'cmd',
        cmd: {
          kind: 'session.input',
          requestId: 'c-9',
          sessionId: 'center-abc',
          text: '看看这张图',
          attachments: [{ fileId: 'f-1', name: '截图.png' }],
        },
      }),
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(seen[0]).toMatchObject({
      sessionId: 'center-abc',
      text: '看看这张图',
      attachments: [{ fileId: 'f-1', name: '截图.png' }],
    })
  })

  it('session.resumeJob：经会话桥回执带新的 agentRequestId；requestId 原样用于重发去重', async () => {
    const harness = makeConnector()
    const seen: Array<{ requestId: string; sessionId: string; jobId: string }> = []
    harness.deps.sessionHandler.handleResumeJob = async (message) => {
      seen.push(message)
      return {
        ok: true,
        data: {
          agentRequestId: 'req-resume-1',
          sessionId: message.sessionId,
          jobId: message.jobId,
        },
      }
    }
    harness.connector.start()
    vi.advanceTimersByTime(1)
    const socket = harness.lastSocket()
    socket.emit('open')
    socket.emit(
      'message',
      JSON.stringify({
        type: 'cmd',
        cmd: {
          kind: 'session.resumeJob',
          requestId: 'web-resume-1',
          sessionId: 'center-abc',
          jobId: 'job-1',
        },
      }),
    )
    // session.resumeJob 走统一的 `runCommand` 外层 await + 内层 await：多等两拍
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(seen).toEqual([{ requestId: 'web-resume-1', sessionId: 'center-abc', jobId: 'job-1' }])
    expect(socket.lastMessage()).toMatchObject({
      type: 'result',
      requestId: 'web-resume-1',
      ok: true,
      data: {
        agentRequestId: 'req-resume-1',
        sessionId: 'center-abc',
        jobId: 'job-1',
      },
    })
  })

  it('session.resumeJob：非 center- 会话被前缀闸门拒绝（E_SESSION_NOT_FOUND），不调会话桥', async () => {
    const harness = makeConnector()
    const handleResumeJob = vi.fn(async () => ({ ok: true }))
    harness.deps.sessionHandler.handleResumeJob = handleResumeJob
    harness.connector.start()
    vi.advanceTimersByTime(1)
    const socket = harness.lastSocket()
    socket.emit('open')
    socket.emit(
      'message',
      JSON.stringify({
        type: 'cmd',
        cmd: {
          kind: 'session.resumeJob',
          requestId: 'web-resume-2',
          sessionId: 'quick',
          jobId: 'job-1',
        },
      }),
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(handleResumeJob).not.toHaveBeenCalled()
    expect(socket.lastMessage()).toMatchObject({
      type: 'result',
      requestId: 'web-resume-2',
      ok: false,
      error: 'E_SESSION_NOT_FOUND',
    })
  })

  it('session.resumeJob：allowRemoteSession=false 被本地闸门拒绝（E_REMOTE_DISABLED）', async () => {
    const harness = makeConnector({ allowRemoteSession: false })
    const handleResumeJob = vi.fn(async () => ({ ok: true }))
    harness.deps.sessionHandler.handleResumeJob = handleResumeJob
    harness.connector.start()
    vi.advanceTimersByTime(1)
    const socket = harness.lastSocket()
    socket.emit('open')
    socket.emit(
      'message',
      JSON.stringify({
        type: 'cmd',
        cmd: {
          kind: 'session.resumeJob',
          requestId: 'web-resume-3',
          sessionId: 'center-abc',
          jobId: 'job-1',
        },
      }),
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(handleResumeJob).not.toHaveBeenCalled()
    expect(socket.lastMessage()).toMatchObject({
      type: 'result',
      requestId: 'web-resume-3',
      ok: false,
      error: 'E_REMOTE_DISABLED',
    })
  })

  it('allowRemoteSession=false：会话命令被本地闸门拒绝（E_REMOTE_DISABLED）', async () => {
    const harness = makeConnector({ allowRemoteSession: false })
    harness.connector.start()
    vi.advanceTimersByTime(1)
    const socket = harness.lastSocket()
    socket.emit('open')
    socket.emit(
      'message',
      JSON.stringify({
        type: 'cmd',
        cmd: { kind: 'session.input', requestId: 'c-2', sessionId: 'center-abc', text: '你好' },
      }),
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(socket.lastMessage()).toMatchObject({
      type: 'result',
      ok: false,
      error: 'E_REMOTE_DISABLED',
    })
  })

  it('config.update：白名单外的补丁整条拒绝；白名单内应用并回 status', async () => {
    const applied: Array<Record<string, unknown>> = []
    const harness = makeConnector()
    harness.deps.applyRemotePatch = async (patch) => {
      applied.push(patch)
      return undefined
    }
    harness.connector.start()
    vi.advanceTimersByTime(1)
    const socket = harness.lastSocket()
    socket.emit('open')
    socket.emit(
      'message',
      JSON.stringify({
        type: 'cmd',
        cmd: { kind: 'config.update', requestId: 'c-3', patch: { 'agent.tools.enabled': false } },
      }),
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(applied).toEqual([{ 'agent.tools.enabled': false }])
    // 应用成功后紧跟一条 status 快照
    const statusIndex = socket.sent.findIndex(
      (m) => JSON.parse(m).type === 'status' && JSON.parse(m).status?.mode,
    )
    expect(statusIndex).toBeGreaterThan(0)

    socket.emit(
      'message',
      JSON.stringify({
        type: 'cmd',
        cmd: { kind: 'config.update', requestId: 'c-4', patch: { 'llm.active': 'evil' } },
      }),
    )
    await Promise.resolve()
    expect(socket.lastMessage()).toMatchObject({ type: 'result', ok: false })
    expect((socket.lastMessage()['error'] as string).startsWith('E_FORBIDDEN_PATH')).toBe(true)
  })

  it('mode.switch 走注入的 switchMode 并回执；allowRemoteConfig=false 时拒绝', async () => {
    const harness = makeConnector({ allowRemoteConfig: false })
    harness.connector.start()
    vi.advanceTimersByTime(1)
    const socket = harness.lastSocket()
    socket.emit('open')
    socket.emit(
      'message',
      JSON.stringify({ type: 'cmd', cmd: { kind: 'mode.switch', requestId: 'c-5', mode: 'work' } }),
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(socket.lastMessage()).toMatchObject({
      type: 'result',
      ok: false,
      error: 'E_REMOTE_DISABLED',
    })
  })
})

describe('CenterConnector · confirm.resolve（docs/12 §5.1）', () => {
  function openSocket(harness: Harness): FakeSocket {
    harness.connector.start()
    vi.advanceTimersByTime(1)
    const socket = harness.lastSocket()
    socket.emit('open')
    return socket
  }

  it('网页端批复命中在途确认：调 resolveConfirm 并回 settled=true', async () => {
    const harness = makeConnector()
    const resolved: Array<[string, boolean]> = []
    harness.deps.resolveConfirm = (confirmId, approved) => {
      resolved.push([confirmId, approved])
      return true
    }
    const socket = openSocket(harness)
    socket.emit(
      'message',
      JSON.stringify({
        type: 'cmd',
        cmd: { kind: 'confirm.resolve', requestId: 'c-9', confirmId: 'confirm-1', approved: true },
      }),
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(resolved).toEqual([['confirm-1', true]])
    expect(socket.lastMessage()).toMatchObject({
      type: 'result',
      requestId: 'c-9',
      ok: true,
      data: { settled: true },
    })
  })

  it('未命中（已超时 / 已本地结算）也回 ok，settled=false 交给网页端提示', async () => {
    const harness = makeConnector()
    harness.deps.resolveConfirm = () => false
    const socket = openSocket(harness)
    socket.emit(
      'message',
      JSON.stringify({
        type: 'cmd',
        cmd: {
          kind: 'confirm.resolve',
          requestId: 'c-10',
          confirmId: 'confirm-x',
          approved: false,
        },
      }),
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(socket.lastMessage()).toMatchObject({
      type: 'result',
      requestId: 'c-10',
      ok: true,
      data: { settled: false },
    })
  })

  it('未注入 resolveConfirm 时不拦截命令，settled=false（端口可缺省）', async () => {
    const harness = makeConnector()
    const socket = openSocket(harness)
    socket.emit(
      'message',
      JSON.stringify({
        type: 'cmd',
        cmd: { kind: 'confirm.resolve', requestId: 'c-11', confirmId: 'confirm-y', approved: true },
      }),
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(socket.lastMessage()).toMatchObject({
      type: 'result',
      ok: true,
      data: { settled: false },
    })
  })
})

describe('CenterConnector · ask.resolve（docs/12 §5，v0.3.3）', () => {
  function openSocket(harness: Harness): FakeSocket {
    harness.connector.start()
    vi.advanceTimersByTime(1)
    const socket = harness.lastSocket()
    socket.emit('open')
    return socket
  }

  it('网页端作答命中在途提问：调 resolveAsk（requestId 即提问卡 id）并回 settled=true', async () => {
    const harness = makeConnector()
    const resolved: Array<{ requestId: string; answers: string[]; skipped?: boolean }> = []
    harness.deps.resolveAsk = (input) => {
      resolved.push(input)
      return true
    }
    const socket = openSocket(harness)
    socket.emit(
      'message',
      JSON.stringify({
        type: 'cmd',
        cmd: {
          kind: 'ask.resolve',
          requestId: 'ask-7',
          sessionId: 'center-a',
          answers: ['stable'],
        },
      }),
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(resolved).toEqual([{ requestId: 'ask-7', answers: ['stable'] }])
    expect(socket.lastMessage()).toMatchObject({
      type: 'result',
      requestId: 'ask-7',
      ok: true,
      data: { settled: true },
    })
  })

  it('跳过：skipped=true 原样透传，空 answers 交服务端按跳过结算', async () => {
    const harness = makeConnector()
    const resolved: Array<{ requestId: string; answers: string[]; skipped?: boolean }> = []
    harness.deps.resolveAsk = (input) => {
      resolved.push(input)
      return true
    }
    const socket = openSocket(harness)
    socket.emit(
      'message',
      JSON.stringify({
        type: 'cmd',
        cmd: {
          kind: 'ask.resolve',
          requestId: 'ask-8',
          sessionId: 'center-a',
          answers: [],
          skipped: true,
        },
      }),
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(resolved).toEqual([{ requestId: 'ask-8', answers: [], skipped: true }])
    expect(socket.lastMessage()).toMatchObject({ ok: true, data: { settled: true } })
  })

  it('一次多问：answersByQuestion 原样透传给 resolveAsk（AskUserAnswerInput 同名字段）', async () => {
    const harness = makeConnector()
    const resolved: Array<{
      requestId: string
      answers: string[]
      answersByQuestion?: string[][]
      skipped?: boolean
    }> = []
    harness.deps.resolveAsk = (input) => {
      resolved.push(input)
      return true
    }
    const socket = openSocket(harness)
    socket.emit(
      'message',
      JSON.stringify({
        type: 'cmd',
        cmd: {
          kind: 'ask.resolve',
          requestId: 'ask-8b',
          sessionId: 'center-a',
          answers: ['stable'],
          answersByQuestion: [['stable'], ['nvidia', 'cuda']],
        },
      }),
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(resolved).toEqual([
      {
        requestId: 'ask-8b',
        answers: ['stable'],
        answersByQuestion: [['stable'], ['nvidia', 'cuda']],
      },
    ])
    expect(socket.lastMessage()).toMatchObject({ ok: true, data: { settled: true } })
  })

  it('未命中 / 未注入：仍回 ok，settled=false（本地卡已作答或已超时，网页端提示「已失效」）', async () => {
    const harness = makeConnector()
    harness.deps.resolveAsk = () => false
    const socket = openSocket(harness)
    socket.emit(
      'message',
      JSON.stringify({
        type: 'cmd',
        cmd: { kind: 'ask.resolve', requestId: 'ask-9', sessionId: 'center-a', answers: ['x'] },
      }),
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(socket.lastMessage()).toMatchObject({ ok: true, data: { settled: false } })

    const bare = makeConnector()
    const socket2 = openSocket(bare)
    socket2.emit(
      'message',
      JSON.stringify({
        type: 'cmd',
        cmd: { kind: 'ask.resolve', requestId: 'ask-10', sessionId: 'center-a', answers: ['x'] },
      }),
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(socket2.lastMessage()).toMatchObject({ ok: true, data: { settled: false } })
  })

  it('allowRemoteSession 关闭：拒绝作答且不结算（闸门比 confirm.resolve 更严）', async () => {
    const harness = makeConnector({ allowRemoteSession: false })
    const resolveAsk = vi.fn(() => true)
    harness.deps.resolveAsk = resolveAsk
    const socket = openSocket(harness)
    socket.emit(
      'message',
      JSON.stringify({
        type: 'cmd',
        cmd: { kind: 'ask.resolve', requestId: 'ask-11', sessionId: 'center-a', answers: ['x'] },
      }),
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(resolveAsk).not.toHaveBeenCalled()
    expect(socket.lastMessage()).toMatchObject({
      type: 'result',
      ok: false,
      error: 'E_REMOTE_DISABLED',
    })
  })
})

describe('CenterConnector · 远程会话管理命令（docs/12 §6.3）', () => {
  interface ManagerSpies {
    listSessions: ReturnType<typeof vi.fn>
    activateSession: ReturnType<typeof vi.fn>
    setVisibility: ReturnType<typeof vi.fn>
    setPermissionMode: ReturnType<typeof vi.fn>
    setProject: ReturnType<typeof vi.fn>
    listProjects: ReturnType<typeof vi.fn>
    addProject: ReturnType<typeof vi.fn>
    browseDirectory: ReturnType<typeof vi.fn>
    mkdir: ReturnType<typeof vi.fn>
    switchLlm: ReturnType<typeof vi.fn>
    history: ReturnType<typeof vi.fn>
    setModel: ReturnType<typeof vi.fn>
  }

  /** 装好 sessionManager 的 harness（默认全部成功，测试可改返回值 / 换实现） */
  function makeManagedConnector(overrides?: Partial<CenterConfig>): {
    harness: Harness
    spies: ManagerSpies
  } {
    const harness = makeConnector(overrides)
    const spies: ManagerSpies = {
      listSessions: vi.fn(async () => [
        {
          sessionId: 'center-abc',
          title: '远程会话',
          updatedAt: '2026-09-27T00:00:00.000Z',
          permissionMode: 'confirm' as const,
          centerVisible: false,
        },
      ]),
      activateSession: vi.fn(async () => ({ ok: true })),
      setVisibility: vi.fn(async () => ({ ok: true })),
      setPermissionMode: vi.fn(async () => ({ ok: true })),
      setProject: vi.fn(async () => ({ ok: true })),
      listProjects: vi.fn(() => [{ id: 'proj-1', name: '演示项目' }]),
      addProject: vi.fn(async (input: { root: string; name?: string }) => ({
        ok: true,
        data: { id: 'proj-new', name: input.name ?? '新项目', root: input.root },
      })),
      browseDirectory: vi.fn(async () => ({
        ok: true,
        data: { path: 'D:\\', entries: [{ name: 'Projects', path: 'D:\\Projects' }] },
      })),
      mkdir: vi.fn(async (input: { parent: string; name: string }) => ({
        ok: true,
        data: { path: `${input.parent}\\${input.name}` },
      })),
      switchLlm: vi.fn(async () => ({ ok: true })),
      history: vi.fn(async () => ({ ok: true, data: [] })),
      setModel: vi.fn(async () => ({ ok: true })),
    }
    harness.deps.sessionManager = {
      listSessions: spies.listSessions,
      activateSession: spies.activateSession,
      setVisibility: spies.setVisibility,
      setPermissionMode: spies.setPermissionMode,
      setProject: spies.setProject,
      listProjects: spies.listProjects,
      addProject: spies.addProject,
      browseDirectory: spies.browseDirectory,
      mkdir: spies.mkdir,
      switchLlm: spies.switchLlm,
      history: spies.history,
      setModel: spies.setModel,
    }
    return { harness, spies }
  }

  async function sendCmd(socket: FakeSocket, cmd: Record<string, unknown>): Promise<void> {
    socket.emit('message', JSON.stringify({ type: 'cmd', cmd }))
    await Promise.resolve()
    await Promise.resolve()
  }

  function openSocket(harness: Harness): FakeSocket {
    harness.connector.start()
    vi.advanceTimersByTime(1)
    const socket = harness.lastSocket()
    socket.emit('open')
    return socket
  }

  it('session.list：回执注入的 CenterSessionSummary 列表', async () => {
    const { harness, spies } = makeManagedConnector()
    const socket = openSocket(harness)
    await sendCmd(socket, { kind: 'session.list', requestId: 'm-1' })
    expect(spies.listSessions).toHaveBeenCalledTimes(1)
    expect(socket.lastMessage()).toMatchObject({
      type: 'result',
      requestId: 'm-1',
      ok: true,
      data: [{ sessionId: 'center-abc', title: '远程会话', centerVisible: false }],
    })
  })

  it('session.activate / visibility / setPermission / setProject / project.list 各自分派', async () => {
    const { harness, spies } = makeManagedConnector()
    const socket = openSocket(harness)

    await sendCmd(socket, { kind: 'session.activate', requestId: 'm-2', sessionId: 'center-abc' })
    expect(spies.activateSession).toHaveBeenCalledWith('center-abc')
    expect(socket.lastMessage()).toMatchObject({ type: 'result', requestId: 'm-2', ok: true })

    await sendCmd(socket, {
      kind: 'session.visibility',
      requestId: 'm-3',
      sessionId: 'center-abc',
      visible: false,
    })
    expect(spies.setVisibility).toHaveBeenCalledWith('center-abc', false)

    await sendCmd(socket, {
      kind: 'session.setPermission',
      requestId: 'm-4',
      sessionId: 'center-abc',
      permissionMode: 'auto',
    })
    expect(spies.setPermissionMode).toHaveBeenCalledWith('center-abc', 'auto')

    await sendCmd(socket, {
      kind: 'session.setProject',
      requestId: 'm-5',
      sessionId: 'center-abc',
      projectId: 'proj-1',
    })
    expect(spies.setProject).toHaveBeenCalledWith('center-abc', 'proj-1')

    // 会话级模型（本轮，docs/06 §3）：providerId 缺省时透传空串（实现端沿用全局激活 provider）
    await sendCmd(socket, {
      kind: 'session.setModel',
      requestId: 'm-5b',
      sessionId: 'center-abc',
      providerId: 'p-session',
      model: 'm-session',
    })
    expect(spies.setModel).toHaveBeenCalledWith('center-abc', 'p-session', 'm-session')

    // model 空串 = 清除覆盖，原样透传（是否合法由实现端裁决）
    await sendCmd(socket, {
      kind: 'session.setModel',
      requestId: 'm-5c',
      sessionId: 'center-abc',
      model: '',
    })
    expect(spies.setModel).toHaveBeenCalledWith('center-abc', '', '')

    await sendCmd(socket, { kind: 'project.list', requestId: 'm-6' })
    expect(socket.lastMessage()).toMatchObject({
      type: 'result',
      requestId: 'm-6',
      ok: true,
      data: [{ id: 'proj-1', name: '演示项目' }],
    })

    await sendCmd(socket, {
      kind: 'project.add',
      requestId: 'm-6a',
      root: 'D:\\Demo',
      name: 'Demo',
    })
    expect(spies.addProject).toHaveBeenCalledWith({ root: 'D:\\Demo', name: 'Demo' })
    await sendCmd(socket, { kind: 'project.browse', requestId: 'm-6b', path: 'D:\\' })
    expect(spies.browseDirectory).toHaveBeenCalledWith({ path: 'D:\\' })
    await sendCmd(socket, {
      kind: 'project.mkdir',
      requestId: 'm-6c',
      parent: 'D:\\',
      name: 'NewDir',
    })
    expect(spies.mkdir).toHaveBeenCalledWith({ parent: 'D:\\', name: 'NewDir' })
  })

  it('session.history：分派 history 并把历史消息数组放进 result.data', async () => {
    const { harness, spies } = makeManagedConnector()
    const socket = openSocket(harness)
    spies.history.mockImplementation(async () => ({
      ok: true,
      data: [{ id: 'm-1', role: 'user', content: 'hi', createdAt: '2026-09-28T00:00:00.000Z' }],
    }))

    await sendCmd(socket, { kind: 'session.history', requestId: 'm-12', sessionId: 'center-abc' })
    expect(spies.history).toHaveBeenCalledWith('center-abc')
    expect(socket.lastMessage()).toMatchObject({
      type: 'result',
      requestId: 'm-12',
      ok: true,
      data: [{ id: 'm-1', role: 'user', content: 'hi' }],
    })

    // 本地会话 id 同样被前缀校验拦下（历史对 Center 不可见）
    await sendCmd(socket, { kind: 'session.history', requestId: 'm-13', sessionId: 'main' })
    expect(socket.lastMessage()).toMatchObject({
      type: 'result',
      requestId: 'm-13',
      ok: false,
      error: 'E_SESSION_NOT_FOUND',
    })
  })

  it('center- 前缀校验：本地会话 id 一律回 E_SESSION_NOT_FOUND（不可见 / 不可切换）', async () => {
    const { harness, spies } = makeManagedConnector()
    const socket = openSocket(harness)

    await sendCmd(socket, { kind: 'session.activate', requestId: 'm-7', sessionId: 'quick' })
    await sendCmd(socket, {
      kind: 'session.visibility',
      requestId: 'm-8',
      sessionId: 'chat-123-1',
      visible: true,
    })
    await sendCmd(socket, {
      kind: 'session.setProject',
      requestId: 'm-9',
      sessionId: 'main',
      projectId: '',
    })

    expect(spies.activateSession).not.toHaveBeenCalled()
    expect(spies.setVisibility).not.toHaveBeenCalled()
    expect(spies.setProject).not.toHaveBeenCalled()
    for (const requestId of ['m-7', 'm-8', 'm-9']) {
      expect(socket.sent.some((m) => JSON.parse(m).requestId === requestId)).toBe(true)
    }
    expect(socket.lastMessage()).toMatchObject({
      type: 'result',
      ok: false,
      error: 'E_SESSION_NOT_FOUND',
    })
  })

  it('allowRemoteSession=false：会话管理命令被本地闸门拒绝', async () => {
    const { harness, spies } = makeManagedConnector({ allowRemoteSession: false })
    const socket = openSocket(harness)
    await sendCmd(socket, { kind: 'session.list', requestId: 'm-10' })
    expect(spies.listSessions).not.toHaveBeenCalled()
    expect(socket.lastMessage()).toMatchObject({ ok: false, error: 'E_REMOTE_DISABLED' })
  })

  // connector 只做分派：reasoningEffort 原样透传给注入的实现端，真正的落值位置在客户端
  // 装配层 `main/index.ts` 的 switchLlm —— v23 起写的是
  // `llm.providers.<providerId>.modelParams.<当前 model>.reasoningEffort`（见 deps 端口注释）。
  it('llm.switch：把 reasoningEffort 原样透传给实现端（落值到 modelParams[<model>] 由该端完成），成功后紧跟一条 status 重报', async () => {
    const { harness, spies } = makeManagedConnector()
    const socket = openSocket(harness)
    const statusCountBefore = socket.sent.filter((m) => JSON.parse(m).type === 'status').length

    await sendCmd(socket, {
      kind: 'llm.switch',
      requestId: 'm-11',
      providerId: 'p2',
      model: 'gpt-next',
      reasoningEffort: 'high',
    })
    expect(spies.switchLlm).toHaveBeenCalledWith({
      providerId: 'p2',
      model: 'gpt-next',
      reasoningEffort: 'high',
    })
    expect(socket.lastMessage()).toMatchObject({ type: 'result', requestId: 'm-11', ok: true })
    // 与 config.update / mode.switch 同款：应用成功后紧跟一条 status 快照
    const statusCountAfter = socket.sent.filter((m) => JSON.parse(m).type === 'status').length
    expect(statusCountAfter).toBe(statusCountBefore + 1)
  })

  it('llm.switch 失败：回执错误、不重报 status；allowRemoteConfig=false 走闸门拒绝', async () => {
    const { harness, spies } = makeManagedConnector()
    spies.switchLlm.mockResolvedValue({ ok: false, error: 'E_INVALID_ARGUMENT: provider 不存在' })
    const socket = openSocket(harness)
    const statusCountBefore = socket.sent.filter((m) => JSON.parse(m).type === 'status').length
    await sendCmd(socket, { kind: 'llm.switch', requestId: 'm-12', providerId: 'nope' })
    expect(socket.lastMessage()).toMatchObject({
      type: 'result',
      ok: false,
      error: 'E_INVALID_ARGUMENT: provider 不存在',
    })
    expect(socket.sent.filter((m) => JSON.parse(m).type === 'status').length).toBe(
      statusCountBefore,
    )

    const gated = makeManagedConnector({ allowRemoteConfig: false })
    const gatedSocket = openSocket(gated.harness)
    await sendCmd(gatedSocket, { kind: 'llm.switch', requestId: 'm-13', providerId: 'p1' })
    expect(gated.spies.switchLlm).not.toHaveBeenCalled()
    expect(gatedSocket.lastMessage()).toMatchObject({ ok: false, error: 'E_REMOTE_DISABLED' })
  })

  it('sessionManager 未注入：会话管理命令回 E_SESSION_NOT_FOUND（老装配器兼容）', async () => {
    const harness = makeConnector()
    const socket = openSocket(harness)
    await sendCmd(socket, { kind: 'session.list', requestId: 'm-14' })
    expect(socket.lastMessage()).toMatchObject({ ok: false, error: 'E_SESSION_NOT_FOUND' })
  })
})

describe('CenterConnector · 远程自动化命令（docs/13 §10）', () => {
  interface AutomationSpies {
    list: ReturnType<typeof vi.fn>
    catalog: ReturnType<typeof vi.fn>
    save: ReturnType<typeof vi.fn>
    delete: ReturnType<typeof vi.fn>
    run: ReturnType<typeof vi.fn>
    history: ReturnType<typeof vi.fn>
  }

  const DEFINITION = {
    id: 'am-1',
    name: '每天问好',
    enabled: true,
    mode: 'agent' as const,
    trigger: { kind: 'daily' as const, params: { at: '08:00' } },
    prompt: '早安汇总',
    createdAt: '2026-09-28T00:00:00.000Z',
    updatedAt: '2026-09-28T00:00:00.000Z',
  }

  /** 装好 automation 端口的 harness（默认全部成功，测试可改返回值） */
  function makeAutomatedConnector(overrides?: Partial<CenterConfig>): {
    harness: Harness
    spies: AutomationSpies
  } {
    const harness = makeConnector(overrides)
    const spies: AutomationSpies = {
      list: vi.fn(async () => ({ user: [DEFINITION], builtin: [] })),
      catalog: vi.fn(() => ({ conditions: [], actions: [] })),
      save: vi.fn(async () => ({ ok: true as const, definition: DEFINITION })),
      delete: vi.fn(async () => ({ ok: true })),
      run: vi.fn(async () => ({ ok: true as const, runId: 'auto-1' })),
      history: vi.fn(async () => []),
    }
    harness.deps.automation = {
      list: spies.list,
      catalog: spies.catalog,
      save: spies.save,
      delete: spies.delete,
      run: spies.run,
      history: spies.history,
    }
    return { harness, spies }
  }

  async function sendCmd(socket: FakeSocket, cmd: Record<string, unknown>): Promise<void> {
    socket.emit('message', JSON.stringify({ type: 'cmd', cmd }))
    await Promise.resolve()
    await Promise.resolve()
  }

  function openSocket(harness: Harness): FakeSocket {
    harness.connector.start()
    vi.advanceTimersByTime(1)
    const socket = harness.lastSocket()
    socket.emit('open')
    return socket
  }

  it('automation.list：转发并回 AutomationListResult；catalog 回组件目录', async () => {
    const { harness, spies } = makeAutomatedConnector()
    const socket = openSocket(harness)

    await sendCmd(socket, { kind: 'automation.list', requestId: 'a-1' })
    expect(spies.list).toHaveBeenCalledTimes(1)
    expect(socket.lastMessage()).toMatchObject({
      type: 'result',
      requestId: 'a-1',
      ok: true,
      data: { user: [{ id: 'am-1', name: '每天问好' }], builtin: [] },
    })

    await sendCmd(socket, { kind: 'automation.catalog', requestId: 'a-2' })
    expect(spies.catalog).toHaveBeenCalledTimes(1)
    expect(socket.lastMessage()).toMatchObject({
      type: 'result',
      requestId: 'a-2',
      ok: true,
      data: { conditions: [], actions: [] },
    })
  })

  it('automation.save：definition 原样透传，成功回 data=definition；失败回 error 文案', async () => {
    const { harness, spies } = makeAutomatedConnector()
    const socket = openSocket(harness)

    await sendCmd(socket, {
      kind: 'automation.save',
      requestId: 'a-3',
      definition: DEFINITION,
    })
    expect(spies.save).toHaveBeenCalledWith(DEFINITION)
    expect(socket.lastMessage()).toMatchObject({
      type: 'result',
      requestId: 'a-3',
      ok: true,
      data: { id: 'am-1', name: '每天问好' },
    })

    spies.save.mockResolvedValue({ ok: false as const, error: '名称不能为空' })
    await sendCmd(socket, { kind: 'automation.save', requestId: 'a-4', definition: {} })
    expect(socket.lastMessage()).toMatchObject({
      type: 'result',
      requestId: 'a-4',
      ok: false,
      error: '名称不能为空',
    })
  })

  it('automation.delete / run：各自分派；run 成功回 data={ runId }', async () => {
    const { harness, spies } = makeAutomatedConnector()
    const socket = openSocket(harness)

    await sendCmd(socket, { kind: 'automation.delete', requestId: 'a-5', id: 'am-1' })
    expect(spies.delete).toHaveBeenCalledWith('am-1')
    expect(socket.lastMessage()).toMatchObject({ type: 'result', requestId: 'a-5', ok: true })

    await sendCmd(socket, { kind: 'automation.run', requestId: 'a-6', id: 'am-1' })
    expect(spies.run).toHaveBeenCalledWith('am-1')
    expect(socket.lastMessage()).toMatchObject({
      type: 'result',
      requestId: 'a-6',
      ok: true,
      data: { runId: 'auto-1' },
    })
  })

  it('automation.history：query 透传（automationId / mode / limit）', async () => {
    const { harness, spies } = makeAutomatedConnector()
    const socket = openSocket(harness)

    await sendCmd(socket, {
      kind: 'automation.history',
      requestId: 'a-7',
      automationId: 'am-1',
      mode: 'agent',
      limit: 20,
    })
    expect(spies.history).toHaveBeenCalledWith({ automationId: 'am-1', mode: 'agent', limit: 20 })

    // 缺省字段不进 query（与协议的「只增不改」一致）
    await sendCmd(socket, { kind: 'automation.history', requestId: 'a-8' })
    expect(spies.history).toHaveBeenLastCalledWith({})
  })

  it('allowRemoteSession=false：自动化命令被本地闸门拒绝（E_REMOTE_DISABLED）', async () => {
    const { harness, spies } = makeAutomatedConnector({ allowRemoteSession: false })
    const socket = openSocket(harness)
    await sendCmd(socket, { kind: 'automation.list', requestId: 'a-9' })
    expect(spies.list).not.toHaveBeenCalled()
    expect(socket.lastMessage()).toMatchObject({ ok: false, error: 'E_REMOTE_DISABLED' })
  })

  it('automation 端口未注入：回 E_SESSION_NOT_FOUND（老装配器兼容）', async () => {
    const harness = makeConnector()
    const socket = openSocket(harness)
    await sendCmd(socket, { kind: 'automation.list', requestId: 'a-10' })
    expect(socket.lastMessage()).toMatchObject({ ok: false, error: 'E_SESSION_NOT_FOUND' })
  })
})

describe('CenterConnector · 确认请求补发队列（docs/12 §5 第 4 步）', () => {
  function openSocket(harness: Harness): FakeSocket {
    harness.connector.start()
    vi.advanceTimersByTime(1)
    const socket = harness.lastSocket()
    socket.emit('open')
    return socket
  }

  it('离线入队 → open 后按 FIFO flush（顺序保持，排在 hello / status 之后）', () => {
    const harness = makeConnector()
    harness.connector.enqueueConfirm({ type: 'confirm.request', n: 1 })
    harness.connector.enqueueConfirm({ type: 'confirm.request', n: 2 })
    expect(harness.connector.pendingConfirmCount()).toBe(2)

    const socket = openSocket(harness)
    // hello(0) status(1) 之后是两条补发
    expect(JSON.parse(socket.sent[2] as string)).toMatchObject({ type: 'confirm.request', n: 1 })
    expect(JSON.parse(socket.sent[3] as string)).toMatchObject({ type: 'confirm.request', n: 2 })
    expect(harness.connector.pendingConfirmCount()).toBe(0)
  })

  it('上限 20 条：满后丢最旧并保留最新', () => {
    const harness = makeConnector()
    for (let i = 0; i < 25; i += 1) {
      harness.connector.enqueueConfirm({ type: 'confirm.request', n: i })
    }
    expect(harness.connector.pendingConfirmCount()).toBe(20)
    // 最旧的 0–4 被丢，从 5 起保留
    const socket = openSocket(harness)
    const queued = socket.sent.slice(2).map((m) => JSON.parse(m).n)
    expect(queued).toHaveLength(20)
    expect(queued[0]).toBe(5)
    expect(queued[19]).toBe(24)
  })

  it('断开后再次入队，重连时再次 flush（队列跨连接存续）', () => {
    const harness = makeConnector()
    const socket = openSocket(harness)
    expect(harness.connector.pendingConfirmCount()).toBe(0)

    socket.emit('close')
    harness.connector.enqueueConfirm({ type: 'confirm.request', n: 1 })
    vi.advanceTimersByTime(1500) // 第一次退避 1s ±20% 抖动，放宽到 1.5s
    const reconnected = harness.lastSocket()
    reconnected.emit('open')
    expect(JSON.parse(reconnected.sent[2] as string)).toMatchObject({
      type: 'confirm.request',
      n: 1,
    })
    expect(harness.connector.pendingConfirmCount()).toBe(0)
  })

  it('提问请求共用同一条队列：与确认请求按入队顺序 flush，计数各记各的', () => {
    const harness = makeConnector()
    harness.connector.enqueueConfirm({ type: 'confirm.request', n: 1 })
    harness.connector.enqueueAsk({ type: 'ask.request', n: 2 })
    harness.connector.enqueueAsk({ type: 'ask.request', n: 3 })
    expect(harness.connector.pendingConfirmCount()).toBe(1)
    expect(harness.connector.pendingAskCount()).toBe(2)

    const socket = openSocket(harness)
    expect(JSON.parse(socket.sent[2] as string)).toMatchObject({ type: 'confirm.request', n: 1 })
    expect(JSON.parse(socket.sent[3] as string)).toMatchObject({ type: 'ask.request', n: 2 })
    expect(JSON.parse(socket.sent[4] as string)).toMatchObject({ type: 'ask.request', n: 3 })
    expect(harness.connector.pendingConfirmCount()).toBe(0)
    expect(harness.connector.pendingAskCount()).toBe(0)
  })

  it('上限对两种请求合并计数：满 20 条丢最旧（不按 kind 各留 20）', () => {
    const harness = makeConnector()
    for (let i = 0; i < 12; i += 1)
      harness.connector.enqueueConfirm({ type: 'confirm.request', n: i })
    for (let i = 0; i < 12; i += 1) harness.connector.enqueueAsk({ type: 'ask.request', n: i })
    expect(harness.connector.pendingConfirmCount() + harness.connector.pendingAskCount()).toBe(20)
    // 最旧的 4 条确认被丢，剩余 8 确认 + 12 提问
    expect(harness.connector.pendingConfirmCount()).toBe(8)
    expect(harness.connector.pendingAskCount()).toBe(12)
  })
})

describe('CenterConnector · 语音中转（docs/12 §6.4）', () => {
  interface VoiceSpies {
    readiness: ReturnType<typeof vi.fn>
    transcribe: ReturnType<typeof vi.fn>
    synthesize: ReturnType<typeof vi.fn>
  }

  /** 装好 voice 端口的 harness（默认两个能力位都 ready，测试可改） */
  function makeVoiceConnector(
    overrides?: Partial<CenterConfig>,
    readiness: { stt: boolean; tts: boolean } = { stt: true, tts: true },
  ): { harness: Harness; spies: VoiceSpies } {
    const harness = makeConnector(overrides)
    const spies: VoiceSpies = {
      readiness: vi.fn(() => readiness),
      transcribe: vi.fn(async () => ({ text: '识别出的文本' })),
      synthesize: vi.fn(async () => ({ audioBase64: 'QUBBQg==', mimeType: 'audio/mpeg' })),
    }
    harness.deps.voice = {
      readiness: spies.readiness,
      transcribe: spies.transcribe,
      synthesize: spies.synthesize,
    }
    return { harness, spies }
  }

  async function sendCmd(socket: FakeSocket, cmd: Record<string, unknown>): Promise<void> {
    socket.emit('message', JSON.stringify({ type: 'cmd', cmd }))
    await Promise.resolve()
    await Promise.resolve()
  }

  function openSocket(harness: Harness): FakeSocket {
    harness.connector.start()
    vi.advanceTimersByTime(1)
    const socket = harness.lastSocket()
    socket.emit('open')
    return socket
  }

  it('stt.transcribe：入参原样透传给本机 service，成功回 data={ text }', async () => {
    const { harness, spies } = makeVoiceConnector()
    const socket = openSocket(harness)

    await sendCmd(socket, {
      kind: 'stt.transcribe',
      requestId: 'v-1',
      audioBase64: 'QUBB',
      mime: 'audio/webm;codecs=opus',
    })
    expect(spies.transcribe).toHaveBeenCalledTimes(1)
    expect(spies.transcribe).toHaveBeenCalledWith({
      audioBase64: 'QUBB',
      mime: 'audio/webm;codecs=opus',
    })
    expect(socket.lastMessage()).toMatchObject({
      type: 'result',
      requestId: 'v-1',
      ok: true,
      data: { text: '识别出的文本' },
    })
  })

  it('tts.synthesize：调本机 service，成功回 data={ audioBase64, mimeType }', async () => {
    const { harness, spies } = makeVoiceConnector()
    const socket = openSocket(harness)

    await sendCmd(socket, { kind: 'tts.synthesize', requestId: 'v-2', text: '你好，世界' })
    expect(spies.synthesize).toHaveBeenCalledWith('你好，世界')
    expect(socket.lastMessage()).toMatchObject({
      type: 'result',
      requestId: 'v-2',
      ok: true,
      data: { audioBase64: 'QUBBQg==', mimeType: 'audio/mpeg' },
    })
  })

  it('未配置（readiness 对应位 false）：回 E_VOICE_NOT_CONFIGURED，不调 service', async () => {
    const { harness, spies } = makeVoiceConnector(undefined, { stt: false, tts: false })
    const socket = openSocket(harness)

    await sendCmd(socket, {
      kind: 'stt.transcribe',
      requestId: 'v-3',
      audioBase64: 'QUBB',
      mime: 'audio/webm',
    })
    await sendCmd(socket, { kind: 'tts.synthesize', requestId: 'v-4', text: '你好' })
    expect(spies.transcribe).not.toHaveBeenCalled()
    expect(spies.synthesize).not.toHaveBeenCalled()
    expect(socket.lastMessage()).toMatchObject({
      type: 'result',
      requestId: 'v-4',
      ok: false,
      error: 'E_VOICE_NOT_CONFIGURED',
    })

    // 单侧配置：STT 未配只挡 STT，TTS 仍可用（两者互不绑定）
    const half = makeVoiceConnector(undefined, { stt: false, tts: true })
    const halfSocket = openSocket(half.harness)
    await sendCmd(halfSocket, {
      kind: 'stt.transcribe',
      requestId: 'v-5',
      audioBase64: 'QUBB',
      mime: 'audio/webm',
    })
    expect(halfSocket.lastMessage()).toMatchObject({ ok: false, error: 'E_VOICE_NOT_CONFIGURED' })
    await sendCmd(halfSocket, { kind: 'tts.synthesize', requestId: 'v-6', text: '你好' })
    expect(halfSocket.lastMessage()).toMatchObject({ ok: true })
  })

  it('voice 端口未注入：回 E_VOICE_NOT_CONFIGURED（老装配器兼容）', async () => {
    const harness = makeConnector()
    const socket = openSocket(harness)

    await sendCmd(socket, { kind: 'tts.synthesize', requestId: 'v-7', text: '你好' })
    expect(socket.lastMessage()).toMatchObject({
      type: 'result',
      requestId: 'v-7',
      ok: false,
      error: 'E_VOICE_NOT_CONFIGURED',
    })
  })

  it('allowRemoteSession=false：语音命令被本地闸门拒绝（E_REMOTE_DISABLED）', async () => {
    const { harness, spies } = makeVoiceConnector({ allowRemoteSession: false })
    const socket = openSocket(harness)

    await sendCmd(socket, {
      kind: 'stt.transcribe',
      requestId: 'v-8',
      audioBase64: 'QUBB',
      mime: 'audio/webm',
    })
    expect(spies.transcribe).not.toHaveBeenCalled()
    expect(socket.lastMessage()).toMatchObject({ ok: false, error: 'E_REMOTE_DISABLED' })
  })

  /**
   * 服务器下发文件（`file.send`，本轮 docs/12 §5）：闸门是 `center.allowFileTransfer`
   *（不是 allowRemoteSession），成功回执带落盘路径。
   */
  it('file.send：闸门为 allowFileTransfer；成功回执带 path', async () => {
    const harness = makeConnector()
    const receive = vi.fn(async () => ({ ok: true, path: 'D:\\Downloads\\报告.pdf' }))
    harness.deps.fileReceiver = { receive }
    const socket = openSocket(harness)

    await sendCmd(socket, {
      kind: 'file.send',
      requestId: 'f-1',
      fileId: 'file-1',
      name: '报告.pdf',
      size: 2048,
    })
    expect(receive).toHaveBeenCalledWith({ fileId: 'file-1', name: '报告.pdf', size: 2048 })
    expect(socket.lastMessage()).toMatchObject({
      type: 'result',
      requestId: 'f-1',
      ok: true,
      data: { path: 'D:\\Downloads\\报告.pdf' },
    })

    // 关掉文件传输：本地闸门直接拒绝，不碰 receiver
    const deniedHarness = makeConnector({ allowFileTransfer: false })
    const deniedReceive = vi.fn(async () => ({ ok: true }))
    deniedHarness.deps.fileReceiver = { receive: deniedReceive }
    const deniedSocket = openSocket(deniedHarness)
    await sendCmd(deniedSocket, {
      kind: 'file.send',
      requestId: 'f-2',
      fileId: 'file-1',
      name: '报告.pdf',
      size: 2048,
    })
    expect(deniedReceive).not.toHaveBeenCalled()
    expect(deniedSocket.lastMessage()).toMatchObject({ ok: false, error: 'E_REMOTE_DISABLED' })
  })

  it('file.send：未注入 fileReceiver（老装配器）回 E_UNSUPPORTED；receiver 报错回该错误', async () => {
    const harness = makeConnector()
    const socket = openSocket(harness)
    await sendCmd(socket, {
      kind: 'file.send',
      requestId: 'f-3',
      fileId: 'file-1',
      name: 'a.txt',
      size: 1,
    })
    expect(socket.lastMessage()).toMatchObject({ ok: false, error: 'E_UNSUPPORTED' })

    const failing = makeConnector()
    failing.deps.fileReceiver = {
      receive: vi.fn(async () => ({ ok: false, error: 'E_IO: 磁盘已满' })),
    }
    const failingSocket = openSocket(failing)
    await sendCmd(failingSocket, {
      kind: 'file.send',
      requestId: 'f-4',
      fileId: 'file-1',
      name: 'a.txt',
      size: 1,
    })
    expect(failingSocket.lastMessage()).toMatchObject({ ok: false, error: 'E_IO: 磁盘已满' })
  })

  it('service 抛错：中文错误文案透传给网页端（超时 / 限流等由 provider 侧描述）', async () => {
    const { harness, spies } = makeVoiceConnector()
    spies.transcribe.mockRejectedValueOnce(new Error('识别超时（30s）'))
    const socket = openSocket(harness)

    await sendCmd(socket, {
      kind: 'stt.transcribe',
      requestId: 'v-9',
      audioBase64: 'QUBB',
      mime: 'audio/webm',
    })
    expect(socket.lastMessage()).toMatchObject({
      type: 'result',
      requestId: 'v-9',
      ok: false,
      error: '识别超时（30s）',
    })
  })
})

describe('CenterConnector · 插件侧栏面板中继（docs/12 §6.5）', () => {
  function openSocket(harness: Harness): FakeSocket {
    harness.connector.start()
    vi.advanceTimersByTime(1)
    const socket = harness.lastSocket()
    socket.emit('open')
    return socket
  }

  async function sendCmd(socket: FakeSocket, cmd: Record<string, unknown>): Promise<void> {
    socket.emit('message', JSON.stringify({ type: 'cmd', cmd }))
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  }

  function results(socket: FakeSocket): Record<string, unknown>[] {
    return socket.sent
      .map((raw) => JSON.parse(raw) as Record<string, unknown>)
      .filter((message) => message['type'] === 'result')
  }

  it('schema 面板：调注入的 panelPanels.invoke 并回执 schema / toast', async () => {
    const harness = makeConnector()
    const invoke = vi.fn(
      async (): Promise<never> =>
        ({
          schema: { version: 1, nodes: [{ type: 'text', text: 'hi' }] },
          toast: '已刷新',
        }) as never,
    )
    harness.deps.pluginPanels = { invoke }
    const socket = openSocket(harness)

    await sendCmd(socket, {
      kind: 'plugin.panelData',
      requestId: 'pp-1',
      pluginId: 'com.example.hello',
      panelId: 'board',
      method: 'submit',
      params: { a: 1 },
      values: { name: 'x' },
    })
    expect(invoke).toHaveBeenCalledWith({
      pluginId: 'com.example.hello',
      panelId: 'board',
      method: 'submit',
      params: { a: 1 },
      values: { name: 'x' },
    })
    expect(results(socket).at(-1)).toMatchObject({
      requestId: 'pp-1',
      ok: true,
      data: {
        schema: { version: 1, nodes: [{ type: 'text', text: 'hi' }] },
        toast: '已刷新',
      },
    })
  })

  it('页面型面板：invoke 返回的 data 原样回执（页面桥按 result.data 取用）', async () => {
    const harness = makeConnector()
    harness.deps.pluginPanels = {
      invoke: async () => ({ data: { data: { count: 2, greeting: '你好' } } }),
    }
    const socket = openSocket(harness)
    await sendCmd(socket, {
      kind: 'plugin.panelData',
      requestId: 'pp-page',
      pluginId: 'com.example.hello',
      panelId: 'info',
      method: 'status',
    })
    expect(results(socket).at(-1)).toMatchObject({
      requestId: 'pp-page',
      ok: true,
      data: { data: { data: { count: 2, greeting: '你好' } } },
    })
  })

  it('闸门关闭 / 未注入 → E_REMOTE_DISABLED / E_UNSUPPORTED；非法 schema 拒绝', async () => {
    const disabled = makeConnector({ allowRemoteSession: false })
    disabled.deps.pluginPanels = { invoke: vi.fn() }
    const socket = openSocket(disabled)
    await sendCmd(socket, {
      kind: 'plugin.panelData',
      requestId: 'pp-off',
      pluginId: 'com.example.hello',
      panelId: 'board',
    })
    expect(results(socket).at(-1)).toMatchObject({ ok: false, error: 'E_REMOTE_DISABLED' })

    const missing = makeConnector()
    const missingSocket = openSocket(missing)
    await sendCmd(missingSocket, {
      kind: 'plugin.panelData',
      requestId: 'pp-missing',
      pluginId: 'com.example.hello',
      panelId: 'board',
    })
    expect(results(missingSocket).at(-1)).toMatchObject({ ok: false, error: 'E_UNSUPPORTED' })

    const harness = makeConnector()
    harness.deps.pluginPanels = {
      invoke: async (): Promise<never> =>
        ({ schema: { version: 1, nodes: [{ type: 'evil' }] } }) as never,
    }
    const invalid = openSocket(harness)
    await sendCmd(invalid, {
      kind: 'plugin.panelData',
      requestId: 'pp-bad',
      pluginId: 'com.example.hello',
      panelId: 'board',
    })
    expect(String(results(invalid).at(-1)?.['error'])).toMatch(/^E_INVALID_SCHEMA/)
  })

  it('method 超长 / params 超 256 KB → E_INVALID_ARGUMENT，且不调 invoke', async () => {
    const harness = makeConnector()
    const invoke = vi.fn()
    harness.deps.pluginPanels = { invoke }
    const socket = openSocket(harness)

    await sendCmd(socket, {
      kind: 'plugin.panelData',
      requestId: 'pp-method',
      pluginId: 'com.example.hello',
      panelId: 'board',
      method: 'x'.repeat(65),
    })
    expect(results(socket).at(-1)).toMatchObject({ ok: false, error: 'E_INVALID_ARGUMENT' })

    await sendCmd(socket, {
      kind: 'plugin.panelData',
      requestId: 'pp-big',
      pluginId: 'com.example.hello',
      panelId: 'board',
      params: { text: 'x'.repeat(300 * 1024) },
    })
    expect(results(socket).at(-1)).toMatchObject({ ok: false, error: 'E_INVALID_ARGUMENT' })
    expect(invoke).not.toHaveBeenCalled()
  })

  it('订阅后才转发事件；断线清空订阅（等服务器重连补发）', async () => {
    const harness = makeConnector()
    const socket = openSocket(harness)

    harness.connector.notifyPanelEvent({
      pluginId: 'com.example.hello',
      panelId: 'board',
      event: 'tick',
    })
    expect(socket.sent.filter((raw) => raw.includes('plugin.event'))).toHaveLength(0)

    await sendCmd(socket, {
      kind: 'plugin.subscribe',
      requestId: 'sub-1',
      pluginId: 'com.example.hello',
      panelId: 'board',
    })
    expect(results(socket).at(-1)).toMatchObject({ ok: true })

    harness.connector.notifyPanelEvent({
      pluginId: 'com.example.hello',
      panelId: 'board',
      event: 'tick',
      payload: { count: 1 },
    })
    expect(socket.lastMessage()).toMatchObject({
      type: 'plugin.event',
      pluginId: 'com.example.hello',
      panelId: 'board',
      event: 'tick',
      payload: { count: 1 },
    })

    // 退订
    await sendCmd(socket, {
      kind: 'plugin.unsubscribe',
      requestId: 'unsub-1',
      pluginId: 'com.example.hello',
      panelId: 'board',
    })
    const before = socket.sent.length
    harness.connector.notifyPanelEvent({
      pluginId: 'com.example.hello',
      panelId: 'board',
      event: 'tick',
    })
    expect(socket.sent.length).toBe(before)

    // 断线重连后本地订阅表已清空：事件不会在服务器补发订阅前偷跑
    socket.emit('close')
    vi.advanceTimersByTime(2000)
    const next = harness.lastSocket()
    next.emit('open')
    harness.connector.notifyPanelEvent({
      pluginId: 'com.example.hello',
      panelId: 'board',
      event: 'tick',
    })
    expect(next.sent.filter((raw) => raw.includes('plugin.event'))).toHaveLength(0)
  })
})
