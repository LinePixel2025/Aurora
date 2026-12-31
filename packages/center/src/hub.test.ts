import { describe, expect, it, vi } from 'vitest'
import { Hub, type ClientConn, type WebConn } from './hub.js'
import type { PushNotification } from './push.js'
import { ClientRegistry } from './clients.js'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ClientStatus } from '@aurora/shared'
import { CENTER_INPUT_ATTACHMENT_LIMIT, CENTER_INPUT_IMAGE_MAX_BYTES } from '@aurora/shared'

interface Harness {
  hub: Hub
  clients: ClientRegistry
  connectClient(clientId: string): { sent: unknown[]; conn: ClientConn }
  connectWeb(user: { id: string; username: string; role: 'admin' | 'user' }): {
    id: string
    sent: unknown[]
    conn: WebConn
  }
}

/**
 * 网页连接 id 用模块级自增：`hub.registerWeb` 以 id 为键，同一用户连两条（两个页签）
 * 不能共用 id，否则第二条会把第一条从 `webConns` 里顶掉（多页签场景的用例需要它们共存）。
 */
let webConnSeq = 0

async function makeHub(): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), 'aurora-center-hub-'))
  const clients = new ClientRegistry({ dataDir: dir })
  await clients.init()
  const hub = new Hub({
    clients,
    usernameOf: (id) => (id === 'u-admin' ? 'root' : `user-${id}`),
    serverVersion: () => '0.0.0-test',
  })
  return {
    hub,
    clients,
    connectClient(clientId) {
      const sent: unknown[] = []
      const conn: ClientConn = {
        clientId,
        send: (m) => sent.push(m),
        close: () => {},
      }
      hub.registerClient(conn, STATUS)
      return { sent, conn }
    },
    connectWeb(user) {
      webConnSeq += 1
      const sent: unknown[] = []
      const conn: WebConn = {
        id: `w-${webConnSeq}`,
        user,
        send: (m) => sent.push(m),
      }
      hub.registerWeb(conn)
      return { id: conn.id, sent, conn }
    },
  }
}

const STATUS: ClientStatus = {
  mode: 'work',
  version: '0.1.6',
  platform: 'win32',
  agent: {
    permissionMode: 'confirm',
    tools: { enabled: true, files: true, search: true, open: true, terminal: true },
  },
  center: {
    allowRemoteSession: true,
    allowRemoteConfig: true,
    allowFileTransfer: true,
    projectManagement: true,
  },
  llm: { activeProviderId: 'p1', model: 'model-1', reasoningEffort: 'medium' },
}

async function seedClient(harness: Harness, clientId: string, ownerUserId: string): Promise<void> {
  await harness.clients.upsert({
    clientId,
    name: clientId,
    ownerUserId,
    version: '0.1.6',
    platform: 'win32',
    mode: 'work',
  })
}

describe('Hub · 会话命令路由', () => {
  it('file.prepare only forwards authorized, valid requests to the selected client', async () => {
    const harness = await makeHub()
    await seedClient(harness, 'c1', 'u1')
    const client = harness.connectClient('c1')
    const owner = harness.connectWeb({ id: 'u1', username: 'owner', role: 'user' })
    const stranger = harness.connectWeb({ id: 'u2', username: 'stranger', role: 'user' })
    const message = {
      type: 'file.prepare' as const,
      requestId: 'prepare',
      clientId: 'c1',
      name: 'test.txt',
      size: 5,
      origin: 'https://center.example',
    }
    client.sent.length = 0
    harness.hub.handleWebMessage(stranger.conn, message)
    expect(client.sent).toHaveLength(0)
    harness.hub.handleWebMessage(owner.conn, { ...message, size: -1 })
    expect(client.sent).toHaveLength(0)
    harness.hub.handleWebMessage(owner.conn, message)
    expect(client.sent).toContainEqual({
      type: 'cmd',
      cmd: {
        kind: 'file.prepare',
        requestId: expect.any(String),
        name: message.name,
        size: 5,
        origin: message.origin,
      },
    })
    harness.hub.removeWeb(owner.id)
  })
  it('session.create 分配 center- 前缀会话并记账属主；事件只回属主与管理员', async () => {
    const harness = await makeHub()
    await seedClient(harness, 'c1', 'u1')
    harness.connectClient('c1')
    const owner = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
    const stranger = harness.connectWeb({ id: 'u2', username: 'u2', role: 'user' })
    const admin = harness.connectWeb({ id: 'u-admin', username: 'root', role: 'admin' })
    // 清掉注册快照，只看后续消息
    owner.sent.length = 0
    stranger.sent.length = 0
    admin.sent.length = 0

    harness.hub.handleWebMessage({ ...owner.conn, id: owner.id } as WebConn, {
      type: 'session.create',
      requestId: 'web-1',
      clientId: 'c1',
    })
    const result = owner.sent.at(-1) as { type: string; ok: boolean; data: { sessionId: string } }
    expect(result.ok).toBe(true)
    expect(result.data.sessionId.startsWith('center-')).toBe(true)

    // 客户端回事件 → 属主与管理员收到，陌生人收不到
    const event = {
      seq: 1,
      type: 'user-message',
      sessionId: result.data.sessionId,
      requestId: 'r',
      content: 'hi',
      createdAt: 0,
    } as never
    harness.hub.handleClientMessage('c1', {
      type: 'session.event',
      sessionId: result.data.sessionId,
      event,
    })
    expect(
      stranger.sent.filter((m) => (m as { type: string }).type === 'client.event'),
    ).toHaveLength(0)
    const ownerEvents = owner.sent.filter((m) => (m as { type: string }).type === 'client.event')
    const adminEvents = admin.sent.filter((m) => (m as { type: string }).type === 'client.event')
    expect(ownerEvents).toHaveLength(1)
    expect(adminEvents).toHaveLength(1)
  })

  it('陌生用户对自己名下之外的客户端发命令 → E_FORBIDDEN；未登记客户端 → E_CLIENT_NOT_FOUND', async () => {
    const harness = await makeHub()
    await seedClient(harness, 'c1', 'u1')
    harness.connectClient('c1')
    const stranger = harness.connectWeb({ id: 'u2', username: 'u2', role: 'user' })
    stranger.sent.length = 0

    harness.hub.handleWebMessage(stranger.conn, {
      type: 'session.input',
      requestId: 'web-2',
      clientId: 'c1',
      sessionId: 'center-x',
      text: 'hi',
    })
    expect((stranger.sent.at(-1) as { error?: string }).error).toBe('E_FORBIDDEN')

    harness.hub.handleWebMessage(stranger.conn, {
      type: 'session.input',
      requestId: 'web-3',
      clientId: 'ghost',
      sessionId: 'center-x',
      text: 'hi',
    })
    expect((stranger.sent.at(-1) as { error?: string }).error).toBe('E_CLIENT_NOT_FOUND')
  })

  it('离线客户端回 E_CLIENT_OFFLINE；回执按 requestId 路由回发起方', async () => {
    const harness = await makeHub()
    await seedClient(harness, 'c-off', 'u1')
    const owner = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
    owner.sent.length = 0

    harness.hub.handleWebMessage(owner.conn, {
      type: 'config.get',
      requestId: 'web-4',
      clientId: 'c-off',
    })
    expect((owner.sent.at(-1) as { error?: string }).error).toBe('E_CLIENT_OFFLINE')

    // 在线后转发并回传回执
    const client = harness.connectClient('c-off')
    client.sent.length = 0
    harness.hub.handleWebMessage(owner.conn, {
      type: 'config.get',
      requestId: 'web-5',
      clientId: 'c-off',
    })
    const forwarded = client.sent.at(-1) as {
      type: string
      cmd: { kind: string; requestId: string }
    }
    expect(forwarded.cmd.kind).toBe('config.get')
    harness.hub.handleClientMessage('c-off', {
      type: 'result',
      requestId: 'web-5',
      ok: true,
      data: { redacted: true },
    })
    const result = owner.sent.at(-1) as { type: string; ok: boolean; data?: unknown }
    expect(result.ok).toBe(true)
    expect(result.data).toEqual({ redacted: true })
  })

  it('config.update 白名单预检：白名单外整条拒绝，不转发', async () => {
    const harness = await makeHub()
    await seedClient(harness, 'c1', 'u1')
    const client = harness.connectClient('c1')
    client.sent.length = 0
    const owner = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
    owner.sent.length = 0

    harness.hub.handleWebMessage(owner.conn, {
      type: 'config.update',
      requestId: 'web-6',
      clientId: 'c1',
      patch: { 'modes.current': 'work', 'llm.active': 'evil' },
    })
    const result = owner.sent.at(-1) as { ok: boolean; error?: string }
    expect(result.ok).toBe(false)
    expect(result.error).toContain('E_FORBIDDEN_PATH')
    expect(client.sent).toHaveLength(0)

    owner.sent.length = 0
    harness.hub.handleWebMessage(owner.conn, {
      type: 'config.update',
      requestId: 'web-7',
      clientId: 'c1',
      patch: { 'agent.tools.enabled': false },
    })
    expect(client.sent).toHaveLength(1)
  })

  it('回执超时：15s 后向网页端合成 E_CLIENT_TIMEOUT', async () => {
    vi.useFakeTimers()
    try {
      const harness = await makeHub()
      await seedClient(harness, 'c1', 'u1')
      harness.connectClient('c1')
      const owner = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
      owner.sent.length = 0
      harness.hub.handleWebMessage(owner.conn, {
        type: 'config.get',
        requestId: 'web-8',
        clientId: 'c1',
      })
      await vi.advanceTimersByTimeAsync(16_000)
      const result = owner.sent.at(-1) as { ok: boolean; error?: string }
      expect(result.ok).toBe(false)
      expect(result.error).toBe('E_CLIENT_TIMEOUT')
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('Hub · 确认卡路由（confirm.request / confirm.resolve）', () => {
  const CONFIRM_REQUEST = {
    confirmId: 'cf-1',
    sessionId: 'center-abc',
    toolName: 'run_command',
    input: { command: 'npm test' },
    createdAt: '2026-09-27T00:00:00.000Z',
    expiresAt: '2026-09-27T00:01:00.000Z',
  }

  it('confirm.request 转发给属主 + 管理员，陌生人不收；未登记客户端忽略', async () => {
    const harness = await makeHub()
    await seedClient(harness, 'c1', 'u1')
    harness.connectClient('c1')
    const owner = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
    const stranger = harness.connectWeb({ id: 'u2', username: 'u2', role: 'user' })
    const admin = harness.connectWeb({ id: 'u-admin', username: 'root', role: 'admin' })
    owner.sent.length = stranger.sent.length = admin.sent.length = 0

    harness.hub.handleClientMessage('c1', { type: 'confirm.request', request: CONFIRM_REQUEST })
    const ownerMsgs = owner.sent.filter((m) => (m as { type: string }).type === 'confirm.request')
    const adminMsgs = admin.sent.filter((m) => (m as { type: string }).type === 'confirm.request')
    expect(ownerMsgs).toHaveLength(1)
    expect(adminMsgs).toHaveLength(1)
    expect(stranger.sent).toHaveLength(0)
    const forwarded = ownerMsgs[0] as {
      clientId: string
      sessionId: string
      request: { confirmId: string }
    }
    expect(forwarded.clientId).toBe('c1')
    expect(forwarded.sessionId).toBe('center-abc')
    expect(forwarded.request.confirmId).toBe('cf-1')

    // 未登记的客户端发确认请求 → 无路由目标，静默忽略
    expect(() =>
      harness.hub.handleClientMessage('c-ghost', {
        type: 'confirm.request',
        request: CONFIRM_REQUEST,
      }),
    ).not.toThrow()
    expect(
      admin.sent.filter((m) => (m as { type: string }).type === 'confirm.request'),
    ).toHaveLength(1)
  })

  it('confirm.resolve 转发为 cmd 给客户端，result 回执按 requestId 转回网页端', async () => {
    const harness = await makeHub()
    await seedClient(harness, 'c1', 'u1')
    const client = harness.connectClient('c1')
    client.sent.length = 0
    const owner = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
    owner.sent.length = 0

    harness.hub.handleWebMessage(owner.conn, {
      type: 'confirm.resolve',
      requestId: 'web-10',
      clientId: 'c1',
      confirmId: 'cf-1',
      approved: true,
    })
    const forwarded = client.sent.at(-1) as {
      type: string
      cmd: { kind: string; requestId: string; confirmId: string; approved: boolean }
    }
    expect(forwarded.cmd.kind).toBe('confirm.resolve')
    expect(forwarded.cmd.confirmId).toBe('cf-1')
    expect(forwarded.cmd.approved).toBe(true)

    // 客户端 result 回执走通用 pending 通道转回网页端
    harness.hub.handleClientMessage('c1', {
      type: 'result',
      requestId: 'web-10',
      ok: true,
      data: { confirmed: true },
    })
    const result = owner.sent.at(-1) as { type: string; ok: boolean; data?: unknown }
    expect(result.ok).toBe(true)
    expect(result.data).toEqual({ confirmed: true })
  })

  it('confirm.resolve 属主校验：非属主拒绝；客户端离线回 E_CLIENT_OFFLINE', async () => {
    const harness = await makeHub()
    await seedClient(harness, 'c1', 'u1')
    harness.connectClient('c1')
    const stranger = harness.connectWeb({ id: 'u2', username: 'u2', role: 'user' })
    stranger.sent.length = 0
    harness.hub.handleWebMessage(stranger.conn, {
      type: 'confirm.resolve',
      requestId: 'web-11',
      clientId: 'c1',
      confirmId: 'cf-1',
      approved: false,
    })
    expect((stranger.sent.at(-1) as { error?: string }).error).toBe('E_FORBIDDEN')

    const owner = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
    owner.sent.length = 0
    harness.hub.removeClient('c1')
    harness.hub.handleWebMessage(owner.conn, {
      type: 'confirm.resolve',
      requestId: 'web-12',
      clientId: 'c1',
      confirmId: 'cf-1',
      approved: true,
    })
    expect((owner.sent.at(-1) as { error?: string }).error).toBe('E_CLIENT_OFFLINE')
  })
})

describe('Hub · 提问卡路由（ask.request / ask.resolve，v0.3.3）', () => {
  const ASK_REQUEST = {
    requestId: 'ask-1',
    sessionId: 'center-abc',
    question: '把产物放哪个目录？',
    header: '目标目录',
    options: [{ label: 'dist' }, { label: 'out', description: '自定义输出' }],
    multiSelect: false,
    expiresAt: Date.now() + 180_000,
  }

  it('ask.request 转发给属主 + 管理员，陌生人不收；畸形帧与未登记客户端都不抛', async () => {
    const harness = await makeHub()
    await seedClient(harness, 'c1', 'u1')
    harness.connectClient('c1')
    const owner = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
    const stranger = harness.connectWeb({ id: 'u2', username: 'u2', role: 'user' })
    const admin = harness.connectWeb({ id: 'u-admin', username: 'root', role: 'admin' })
    owner.sent.length = stranger.sent.length = admin.sent.length = 0

    harness.hub.handleClientMessage('c1', { type: 'ask.request', request: ASK_REQUEST })
    const ownerMsgs = owner.sent.filter((m) => (m as { type: string }).type === 'ask.request')
    const adminMsgs = admin.sent.filter((m) => (m as { type: string }).type === 'ask.request')
    expect(ownerMsgs).toHaveLength(1)
    expect(adminMsgs).toHaveLength(1)
    expect(stranger.sent).toHaveLength(0)
    const forwarded = ownerMsgs[0] as {
      clientId: string
      sessionId: string
      request: { requestId: string; question: string; multiSelect: boolean }
    }
    expect(forwarded.clientId).toBe('c1')
    expect(forwarded.sessionId).toBe('center-abc')
    expect(forwarded.request.requestId).toBe('ask-1')
    expect(forwarded.request.question).toBe('把产物放哪个目录？')
    expect(forwarded.request.multiSelect).toBe(false)

    // 缺 request 的畸形帧（P1-02 同族）：必须静默丢弃，不能抛 TypeError 逃出监听器
    expect(() =>
      harness.hub.handleClientMessage('c1', { type: 'ask.request' } as never),
    ).not.toThrow()
    expect(admin.sent.filter((m) => (m as { type: string }).type === 'ask.request')).toHaveLength(1)

    // 未登记的客户端 → 无路由目标，静默忽略
    expect(() =>
      harness.hub.handleClientMessage('c-ghost', { type: 'ask.request', request: ASK_REQUEST }),
    ).not.toThrow()
  })

  it('未过期的提问在新网页连上时回放；过期项入站即丢且不回放', async () => {
    const harness = await makeHub()
    await seedClient(harness, 'c1', 'u1')
    harness.connectClient('c1')
    const owner = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
    owner.sent.length = 0
    harness.hub.handleClientMessage('c1', { type: 'ask.request', request: ASK_REQUEST })
    harness.hub.handleClientMessage('c1', {
      type: 'ask.request',
      request: { ...ASK_REQUEST, requestId: 'ask-old', expiresAt: Date.now() - 1 },
    })
    expect(owner.sent.filter((m) => (m as { type: string }).type === 'ask.request')).toHaveLength(1)

    // 新页签（用户刷新页面）连上：未过期的那条被回放
    const refreshed = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
    const replayed = refreshed.sent.filter((m) => (m as { type: string }).type === 'ask.request')
    expect(replayed).toHaveLength(1)
    expect((replayed[0] as { request: { requestId: string } }).request.requestId).toBe('ask-1')
    // 陌生人的新页签不收
    const stranger = harness.connectWeb({ id: 'u2', username: 'u2', role: 'user' })
    expect(
      stranger.sent.filter((m) => (m as { type: string }).type === 'ask.request'),
    ).toHaveLength(0)
  })

  it('ask.resolve 转发为 cmd 并从待答表摘除；result 回执转回网页端', async () => {
    const harness = await makeHub()
    await seedClient(harness, 'c1', 'u1')
    const client = harness.connectClient('c1')
    client.sent.length = 0
    const owner = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
    owner.sent.length = 0
    harness.hub.handleClientMessage('c1', { type: 'ask.request', request: ASK_REQUEST })

    // 更正 requestId 语义：ask.resolve 的 requestId **就是提问卡 id**（客户端分配），
    // 不是网页端新生成的命令 id —— 回执也用它关联（见 protocol.ts 的注释）。
    harness.hub.handleWebMessage(owner.conn, {
      type: 'ask.resolve',
      requestId: 'ask-1',
      clientId: 'c1',
      sessionId: 'center-abc',
      answers: ['dist'],
      answersByQuestion: [['dist'], ['nvidia', 'cuda']],
    })
    const forwarded = client.sent.at(-1) as {
      type: string
      cmd: {
        kind: string
        requestId: string
        sessionId: string
        answers: string[]
        answersByQuestion?: string[][]
        skipped?: boolean
      }
    }
    expect(forwarded.cmd.kind).toBe('ask.resolve')
    expect(forwarded.cmd.requestId).toBe('ask-1')
    expect(forwarded.cmd.sessionId).toBe('center-abc')
    expect(forwarded.cmd.answers).toEqual(['dist'])
    expect(forwarded.cmd.answersByQuestion).toEqual([['dist'], ['nvidia', 'cuda']])
    expect(forwarded.cmd.skipped).toBeUndefined()

    // 已作答 → 摘除；后续连上的页签不再回放
    const later = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
    expect(later.sent.filter((m) => (m as { type: string }).type === 'ask.request')).toHaveLength(0)

    // 客户端 result（{ settled }）走通用 pending 通道转回网页端
    harness.hub.handleClientMessage('c1', {
      type: 'result',
      requestId: 'ask-1',
      ok: true,
      data: { settled: false },
    })
    const result = owner.sent.at(-1) as { type: string; ok: boolean; data?: unknown }
    expect(result.ok).toBe(true)
    expect(result.data).toEqual({ settled: false })
  })

  it('ask.resolve 属主校验与离线判定同其他命令（非属主 E_FORBIDDEN、离线 E_CLIENT_OFFLINE）', async () => {
    const harness = await makeHub()
    await seedClient(harness, 'c1', 'u1')
    harness.connectClient('c1')
    const stranger = harness.connectWeb({ id: 'u2', username: 'u2', role: 'user' })
    stranger.sent.length = 0
    harness.hub.handleWebMessage(stranger.conn, {
      type: 'ask.resolve',
      requestId: 'web-21',
      clientId: 'c1',
      sessionId: 'center-abc',
      answers: ['dist'],
    })
    expect((stranger.sent.at(-1) as { error?: string }).error).toBe('E_FORBIDDEN')

    const owner = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
    owner.sent.length = 0
    harness.hub.removeClient('c1')
    harness.hub.handleWebMessage(owner.conn, {
      type: 'ask.resolve',
      requestId: 'web-22',
      clientId: 'c1',
      sessionId: 'center-abc',
      answers: ['dist'],
    })
    expect((owner.sent.at(-1) as { error?: string }).error).toBe('E_CLIENT_OFFLINE')
  })

  it('ask.resolve 的畸形 answersByQuestion 清洗为 undefined 不下发（stringMatrixOf）', async () => {
    const harness = await makeHub()
    await seedClient(harness, 'c1', 'u1')
    const client = harness.connectClient('c1')
    client.sent.length = 0
    const owner = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
    owner.sent.length = 0

    const send = (answersByQuestion: unknown) =>
      harness.hub.handleWebMessage(owner.conn, {
        type: 'ask.resolve',
        requestId: 'ask-x',
        clientId: 'c1',
        sessionId: 'center-abc',
        answers: ['x'],
        ...(answersByQuestion === undefined ? {} : { answersByQuestion }),
      } as Parameters<typeof harness.hub.handleWebMessage>[0])

    // 非数组 / 元素非数组 / 组内含非字符串：整体丢弃
    for (const bad of ['x', {}, [['a'], 3], [['a', 1]]]) {
      client.sent.length = 0
      send(bad)
      const forwarded = client.sent.at(-1) as {
        cmd: { answersByQuestion?: string[][] }
      }
      expect('answersByQuestion' in forwarded.cmd).toBe(false)
    }

    // 合法矩阵照常下发
    send([['a'], ['b', 'c']])
    const forwarded = client.sent.at(-1) as { cmd: { answersByQuestion?: string[][] } }
    expect(forwarded.cmd.answersByQuestion).toEqual([['a'], ['b', 'c']])
  })

  it('registerClient 重连时保留上一轮的 voice 能力位（hello 占位快照不含它）', async () => {
    const harness = await makeHub()
    const withVoice: ClientStatus = { ...STATUS, voice: { stt: true, tts: false } }
    harness.hub.registerClient({ clientId: 'c1', send: () => {}, close: () => {} }, withVoice)
    harness.hub.handleClientMessage('c1', { type: 'status', status: withVoice })
    expect(harness.hub.getStatus('c1')?.voice).toEqual({ stt: true, tts: false })

    // 重连：hello 派生的占位快照（无 voice）不得把能力位抹掉
    harness.hub.registerClient({ clientId: 'c1', send: () => {}, close: () => {} }, STATUS)
    expect(harness.hub.getStatus('c1')?.voice).toEqual({ stt: true, tts: false })

    // 真 status 到达后按新值刷新（用户重连前关掉了语音）
    harness.hub.handleClientMessage('c1', {
      type: 'status',
      status: { ...STATUS, voice: { stt: false, tts: false } },
    })
    expect(harness.hub.getStatus('c1')?.voice).toEqual({ stt: false, tts: false })

    // 从未上报过 voice 的客户端（旧版）重连后依旧没有该字段（不凭空造 true）
    harness.hub.registerClient({ clientId: 'c2', send: () => {}, close: () => {} }, STATUS)
    harness.hub.registerClient(
      { clientId: 'c2', send: () => {}, close: () => {} },
      { ...STATUS, mode: 'classroom' },
    )
    expect(harness.hub.getStatus('c2')?.voice).toBeUndefined()
    expect(harness.hub.getStatus('c2')?.mode).toBe('classroom')
  })
})

describe('Hub · 状态与文件通知', () => {
  it('clients 快照按角色过滤：user 只见自己的，admin 见全部；在线状态准确', async () => {
    const harness = await makeHub()
    await seedClient(harness, 'c1', 'u1')
    await seedClient(harness, 'c2', 'u2')
    harness.connectClient('c1')

    const u1 = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
    const admin = harness.connectWeb({ id: 'u-admin', username: 'root', role: 'admin' })
    const u1Snap = u1.sent.filter((m) => (m as { type: string }).type === 'clients').at(-1) as {
      clients: Array<{ clientId: string; online: boolean; ownerUsername: string }>
    }
    const adminSnap = admin.sent
      .filter((m) => (m as { type: string }).type === 'clients')
      .at(-1) as {
      clients: Array<{ clientId: string; online: boolean }>
    }
    expect(u1Snap.clients.map((c) => c.clientId)).toEqual(['c1'])
    expect(u1Snap.clients[0]?.online).toBe(true)
    expect(u1Snap.clients[0]?.ownerUsername).toBe('user-u1')
    expect(adminSnap.clients).toHaveLength(2)
    expect(adminSnap.clients.find((c) => c.clientId === 'c2')?.online).toBe(false)
  })

  it('file.received 发给属主与管理员，不发给其他用户', async () => {
    const harness = await makeHub()
    await seedClient(harness, 'c1', 'u1')
    const owner = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
    const stranger = harness.connectWeb({ id: 'u2', username: 'u2', role: 'user' })
    const admin = harness.connectWeb({ id: 'u-admin', username: 'root', role: 'admin' })
    owner.sent.length = stranger.sent.length = admin.sent.length = 0

    harness.hub.broadcastFileReceived(
      { fileId: 'f-1', clientId: 'c1', name: 'report.pdf', size: 12, at: new Date().toISOString() },
      'u1',
    )
    expect(owner.sent.filter((m) => (m as { type: string }).type === 'file.received')).toHaveLength(
      1,
    )
    expect(admin.sent.filter((m) => (m as { type: string }).type === 'file.received')).toHaveLength(
      1,
    )
    expect(
      stranger.sent.filter((m) => (m as { type: string }).type === 'file.received'),
    ).toHaveLength(0)
  })

  it('客户端断开后会话记账被清理；事件按登记表属主回落路由', async () => {
    const harness = await makeHub()
    await seedClient(harness, 'c1', 'u1')
    harness.connectClient('c1')
    const owner = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
    owner.sent.length = 0
    harness.hub.handleWebMessage(owner.conn, {
      type: 'session.create',
      requestId: 'web-9',
      clientId: 'c1',
    })
    const { sessionId } = (owner.sent.at(-1) as { data: { sessionId: string } }).data
    harness.hub.removeClient('c1')
    harness.hub.dropClientSessions('c1')
    owner.sent.length = 0
    harness.hub.handleClientMessage('c1', {
      type: 'session.event',
      sessionId,
      event: { seq: 1 } as never,
    })
    // 记账已清，但客户端登记表仍在 → 事件按登记表属主回落路由（本地历史会话同款语义）
    expect(owner.sent.filter((m) => (m as { type: string }).type === 'client.event')).toHaveLength(
      1,
    )
  })

  it('重连竞态：旧连接的迟到 close 不会把新连接删掉（带上 conn 做身份校验）', async () => {
    const harness = await makeHub()
    await seedClient(harness, 'c1', 'u1')
    const first = harness.connectClient('c1')
    const admin = harness.connectWeb({ id: 'u-admin', username: 'root', role: 'admin' })

    // 同一 clientId 的新连接先注册完成（重连的常见顺序）
    const second = harness.connectClient('c1')
    expect(harness.hub.isOnline('c1')).toBe(true)

    // 旧连接的 close 现在才到达：传它自己 → 不该动新连接
    admin.sent.length = 0
    expect(harness.hub.removeClient('c1', first.conn)).toBe(false)
    expect(harness.hub.isOnline('c1')).toBe(true)
    // 也不该广播"离线"（没有任何 clients 快照发出）
    expect(admin.sent.filter((m) => (m as { type: string }).type === 'clients')).toHaveLength(0)

    // 新连接真的断开时才生效，并广播一次
    expect(harness.hub.removeClient('c1', second.conn)).toBe(true)
    expect(harness.hub.isOnline('c1')).toBe(false)
    expect(admin.sent.filter((m) => (m as { type: string }).type === 'clients')).toHaveLength(1)

    // 不带 conn（管理员主动踢人 / 心跳清场）仍按 clientId 无差别生效
    const third = harness.connectClient('c1')
    expect(third.conn.clientId).toBe('c1')
    expect(harness.hub.removeClient('c1')).toBe(true)
    expect(harness.hub.isOnline('c1')).toBe(false)
    // 已经没有这条连接了：重复调用返回 false，不重复广播
    expect(harness.hub.removeClient('c1')).toBe(false)
  })
})

describe('Hub · 远程自动化命令（docs/13 §10）', () => {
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

  it('6 个 automation 命令原样转发给目标客户端，cmd 形状正确；缺省字段不进 cmd', async () => {
    const harness = await makeHub()
    await seedClient(harness, 'c1', 'u1')
    const client = harness.connectClient('c1')
    client.sent.length = 0
    const owner = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
    owner.sent.length = 0

    const cases: Array<{ message: Parameters<Hub['handleWebMessage']>[1]; expectCmd: unknown }> = [
      {
        message: { type: 'automation.list', requestId: 'au-1', clientId: 'c1' },
        expectCmd: { kind: 'automation.list', requestId: 'au-1' },
      },
      {
        message: { type: 'automation.catalog', requestId: 'au-2', clientId: 'c1' },
        expectCmd: { kind: 'automation.catalog', requestId: 'au-2' },
      },
      {
        message: {
          type: 'automation.save',
          requestId: 'au-3',
          clientId: 'c1',
          definition: DEFINITION,
        },
        expectCmd: {
          kind: 'automation.save',
          requestId: 'au-3',
          definition: DEFINITION,
        },
      },
      {
        message: { type: 'automation.delete', requestId: 'au-4', clientId: 'c1', id: 'am-1' },
        expectCmd: { kind: 'automation.delete', requestId: 'au-4', id: 'am-1' },
      },
      {
        message: { type: 'automation.run', requestId: 'au-5', clientId: 'c1', id: 'am-1' },
        expectCmd: { kind: 'automation.run', requestId: 'au-5', id: 'am-1' },
      },
      {
        message: {
          type: 'automation.history',
          requestId: 'au-6',
          clientId: 'c1',
          automationId: 'am-1',
          mode: 'agent',
          limit: 20,
        },
        expectCmd: {
          kind: 'automation.history',
          requestId: 'au-6',
          automationId: 'am-1',
          mode: 'agent',
          limit: 20,
        },
      },
      {
        message: { type: 'automation.history', requestId: 'au-7', clientId: 'c1' },
        expectCmd: { kind: 'automation.history', requestId: 'au-7' },
      },
    ]

    for (const [i, { message, expectCmd }] of cases.entries()) {
      harness.hub.handleWebMessage(owner.conn, message)
      const forwarded = client.sent.at(i) as { type: string; cmd: Record<string, unknown> }
      expect(forwarded.type).toBe('cmd')
      expect(forwarded.cmd).toEqual(expectCmd)
    }
    // 转发成功时网页端只有等回执，不立即收任何消息
    expect(owner.sent).toHaveLength(0)
  })

  it('automation.list 的 result 回执按 requestId 转回网页端；拒绝路径与既有命令一致', async () => {
    const harness = await makeHub()
    await seedClient(harness, 'c1', 'u1')
    const client = harness.connectClient('c1')
    client.sent.length = 0
    const stranger = harness.connectWeb({ id: 'u2', username: 'u2', role: 'user' })
    const owner = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
    owner.sent.length = 0

    harness.hub.handleWebMessage(stranger.conn, {
      type: 'automation.list',
      requestId: 'au-10',
      clientId: 'c1',
    })
    expect((stranger.sent.at(-1) as { error?: string }).error).toBe('E_FORBIDDEN')

    harness.hub.handleWebMessage(owner.conn, {
      type: 'automation.list',
      requestId: 'au-11',
      clientId: 'c1',
    })
    harness.hub.handleClientMessage('c1', {
      type: 'result',
      requestId: 'au-11',
      ok: true,
      data: { user: [DEFINITION], builtin: [] },
    })
    const result = owner.sent.at(-1) as { type: string; ok: boolean; data?: unknown }
    expect(result.ok).toBe(true)
    expect(result.data).toEqual({ user: [DEFINITION], builtin: [] })
  })
})

describe('Hub · 远程会话管理与 LLM 切换（docs/12 §6.3）', () => {
  it('7 个新命令原样转发给目标客户端，cmd 形状正确', async () => {
    const harness = await makeHub()
    await seedClient(harness, 'c1', 'u1')
    const client = harness.connectClient('c1')
    client.sent.length = 0
    const owner = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
    owner.sent.length = 0

    const cases: Array<{ message: Parameters<Hub['handleWebMessage']>[1]; expectCmd: unknown }> = [
      {
        message: { type: 'session.list', requestId: 'r1', clientId: 'c1' },
        expectCmd: { kind: 'session.list', requestId: 'r1' },
      },
      {
        message: {
          type: 'session.activate',
          requestId: 'r2',
          clientId: 'c1',
          sessionId: 'center-a',
        },
        expectCmd: { kind: 'session.activate', requestId: 'r2', sessionId: 'center-a' },
      },
      {
        message: {
          type: 'session.visibility',
          requestId: 'r3',
          clientId: 'c1',
          sessionId: 'center-a',
          visible: false,
        },
        expectCmd: {
          kind: 'session.visibility',
          requestId: 'r3',
          sessionId: 'center-a',
          visible: false,
        },
      },
      {
        message: {
          type: 'session.setPermission',
          requestId: 'r4',
          clientId: 'c1',
          sessionId: 'center-a',
          permissionMode: 'auto',
        },
        expectCmd: {
          kind: 'session.setPermission',
          requestId: 'r4',
          sessionId: 'center-a',
          permissionMode: 'auto',
        },
      },
      {
        message: {
          type: 'session.setProject',
          requestId: 'r5',
          clientId: 'c1',
          sessionId: 'center-a',
          projectId: 'proj-1',
        },
        expectCmd: {
          kind: 'session.setProject',
          requestId: 'r5',
          sessionId: 'center-a',
          projectId: 'proj-1',
        },
      },
      {
        message: { type: 'project.list', requestId: 'r6', clientId: 'c1' },
        expectCmd: { kind: 'project.list', requestId: 'r6' },
      },
      {
        message: {
          type: 'project.add',
          requestId: 'r6-p1',
          clientId: 'c1',
          root: 'D:\\Repo',
          name: 'Repo',
        },
        expectCmd: { kind: 'project.add', requestId: 'r6-p1', root: 'D:\\Repo', name: 'Repo' },
      },
      {
        message: { type: 'project.browse', requestId: 'r6-p2', clientId: 'c1', path: 'D:\\' },
        expectCmd: { kind: 'project.browse', requestId: 'r6-p2', path: 'D:\\' },
      },
      {
        message: {
          type: 'project.mkdir',
          requestId: 'r6-p3',
          clientId: 'c1',
          parent: 'D:\\',
          name: 'Sub',
        },
        expectCmd: { kind: 'project.mkdir', requestId: 'r6-p3', parent: 'D:\\', name: 'Sub' },
      },
      {
        // 会话级模型（本轮，docs/06 §3）：原样透传 providerId + model
        message: {
          type: 'session.setModel',
          requestId: 'r6b',
          clientId: 'c1',
          sessionId: 'center-a',
          providerId: 'p2',
          model: 'model-9',
        },
        expectCmd: {
          kind: 'session.setModel',
          requestId: 'r6b',
          sessionId: 'center-a',
          providerId: 'p2',
          model: 'model-9',
        },
      },
      {
        message: {
          type: 'llm.switch',
          requestId: 'r7',
          clientId: 'c1',
          providerId: 'p2',
          model: 'model-9',
          reasoningEffort: 'high',
        },
        expectCmd: {
          kind: 'llm.switch',
          requestId: 'r7',
          providerId: 'p2',
          model: 'model-9',
          reasoningEffort: 'high',
        },
      },
    ]

    for (const [i, { message, expectCmd }] of cases.entries()) {
      harness.hub.handleWebMessage(owner.conn, message)
      const forwarded = client.sent.at(i) as { type: string; cmd: Record<string, unknown> }
      expect(forwarded.type).toBe('cmd')
      expect(forwarded.cmd).toEqual(expectCmd)
    }
    // 转发成功时网页端只有等回执，不立即收任何消息
    expect(owner.sent).toHaveLength(0)
  })

  it('llm.switch 缺省字段不进 cmd；不做白名单预检（路径像 config 路径也原样转发）', async () => {
    const harness = await makeHub()
    await seedClient(harness, 'c1', 'u1')
    const client = harness.connectClient('c1')
    client.sent.length = 0
    const owner = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
    owner.sent.length = 0

    harness.hub.handleWebMessage(owner.conn, {
      type: 'llm.switch',
      requestId: 'r8',
      clientId: 'c1',
      model: 'model-2',
    })
    const forwarded = client.sent.at(-1) as { type: string; cmd: Record<string, unknown> }
    expect(forwarded.cmd).toEqual({ kind: 'llm.switch', requestId: 'r8', model: 'model-2' })
  })

  it('session.history 转发给目标客户端；result.data（历史消息数组）按 requestId 转回网页端', async () => {
    const harness = await makeHub()
    await seedClient(harness, 'c1', 'u1')
    const client = harness.connectClient('c1')
    client.sent.length = 0
    const stranger = harness.connectWeb({ id: 'u2', username: 'u2', role: 'user' })
    const owner = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
    owner.sent.length = 0

    harness.hub.handleWebMessage(stranger.conn, {
      type: 'session.history',
      requestId: 'h0',
      clientId: 'c1',
      sessionId: 'center-a',
    })
    expect((stranger.sent.at(-1) as { error?: string }).error).toBe('E_FORBIDDEN')

    harness.hub.handleWebMessage(owner.conn, {
      type: 'session.history',
      requestId: 'h1',
      clientId: 'c1',
      sessionId: 'center-a',
    })
    const forwarded = client.sent.at(-1) as {
      type: string
      cmd: { kind: string; requestId: string; sessionId: string }
    }
    expect(forwarded.type).toBe('cmd')
    expect(forwarded.cmd).toEqual({
      kind: 'session.history',
      requestId: 'h1',
      sessionId: 'center-a',
    })

    harness.hub.handleClientMessage('c1', {
      type: 'result',
      requestId: 'h1',
      ok: true,
      data: [{ id: 'm1', role: 'user', content: 'hi', createdAt: '2026-09-28T00:00:00.000Z' }],
    })
    const result = owner.sent.at(-1) as { type: string; ok: boolean; data?: unknown }
    expect(result.ok).toBe(true)
    expect(Array.isArray(result.data)).toBe(true)
  })

  it('session.readImage 转发 imageId，并把 data URL 回执原样转回网页端', async () => {
    const harness = await makeHub()
    await seedClient(harness, 'c1', 'u1')
    const client = harness.connectClient('c1')
    client.sent.length = 0
    const owner = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
    owner.sent.length = 0

    harness.hub.handleWebMessage(owner.conn, {
      type: 'session.readImage',
      requestId: 'img-r1',
      clientId: 'c1',
      sessionId: 'center-a',
      imageId: 'img-1',
    })
    expect((client.sent.at(-1) as { cmd: unknown }).cmd).toEqual({
      kind: 'session.readImage',
      requestId: 'img-r1',
      sessionId: 'center-a',
      imageId: 'img-1',
    })

    const data = {
      dataUrl: 'data:image/png;base64,AA==',
      name: 'proof.png',
      mime: 'image/png',
    }
    harness.hub.handleClientMessage('c1', {
      type: 'result',
      requestId: 'img-r1',
      ok: true,
      data,
    })
    expect(owner.sent.at(-1)).toMatchObject({ type: 'result', requestId: 'img-r1', ok: true, data })
  })

  it('新命令的拒绝路径：非属主 E_FORBIDDEN、未登记客户端 E_CLIENT_NOT_FOUND、离线 E_CLIENT_OFFLINE', async () => {
    const harness = await makeHub()
    await seedClient(harness, 'c1', 'u1')
    harness.connectClient('c1')
    const stranger = harness.connectWeb({ id: 'u2', username: 'u2', role: 'user' })
    const owner = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })

    harness.hub.handleWebMessage(stranger.conn, {
      type: 'session.list',
      requestId: 'r10',
      clientId: 'c1',
    })
    expect((stranger.sent.at(-1) as { error?: string }).error).toBe('E_FORBIDDEN')

    harness.hub.handleWebMessage(owner.conn, {
      type: 'session.list',
      requestId: 'r11',
      clientId: 'ghost',
    })
    expect((owner.sent.at(-1) as { error?: string }).error).toBe('E_CLIENT_NOT_FOUND')

    harness.hub.removeClient('c1')
    harness.hub.handleWebMessage(owner.conn, {
      type: 'llm.switch',
      requestId: 'r12',
      clientId: 'c1',
      model: 'model-2',
    })
    expect((owner.sent.at(-1) as { error?: string }).error).toBe('E_CLIENT_OFFLINE')
  })

  it('session.event 属主回落：无 sessionOwners 记录时按客户端登记表属主 + 管理员路由', async () => {
    const harness = await makeHub()
    await seedClient(harness, 'c1', 'u1')
    harness.connectClient('c1')
    const owner = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
    const stranger = harness.connectWeb({ id: 'u2', username: 'u2', role: 'user' })
    const admin = harness.connectWeb({ id: 'u-admin', username: 'root', role: 'admin' })
    owner.sent.length = stranger.sent.length = admin.sent.length = 0

    // 客户端本地已有历史 center- 会话：没有任何 session.create / 会话类命令记账
    harness.hub.handleClientMessage('c1', {
      type: 'session.event',
      sessionId: 'center-legacy',
      event: { seq: 1 } as never,
    })
    expect(owner.sent.filter((m) => (m as { type: string }).type === 'client.event')).toHaveLength(
      1,
    )
    expect(admin.sent.filter((m) => (m as { type: string }).type === 'client.event')).toHaveLength(
      1,
    )
    expect(
      stranger.sent.filter((m) => (m as { type: string }).type === 'client.event'),
    ).toHaveLength(0)

    // 客户端不在登记表 → 无法确定属主，丢弃
    expect(() =>
      harness.hub.handleClientMessage('c-ghost', {
        type: 'session.event',
        sessionId: 'center-legacy',
        event: { seq: 2 } as never,
      }),
    ).not.toThrow()
    expect(admin.sent.filter((m) => (m as { type: string }).type === 'client.event')).toHaveLength(
      1,
    )
  })

  it('session.activate 等会话类命令顺带补记属主：之后该会话的事件按记账属主路由', async () => {
    const harness = await makeHub()
    await seedClient(harness, 'c1', 'u1')
    harness.connectClient('c1')
    const owner = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
    const stranger = harness.connectWeb({ id: 'u2', username: 'u2', role: 'user' })
    const admin = harness.connectWeb({ id: 'u-admin', username: 'root', role: 'admin' })

    // 直接 activate 一个未 create 的会话 → forwardCommand 补记 u1 为属主
    harness.hub.handleWebMessage(owner.conn, {
      type: 'session.activate',
      requestId: 'r20',
      clientId: 'c1',
      sessionId: 'center-adopted',
    })
    owner.sent.length = stranger.sent.length = admin.sent.length = 0

    harness.hub.handleClientMessage('c1', {
      type: 'session.event',
      sessionId: 'center-adopted',
      event: { seq: 1 } as never,
    })
    expect(owner.sent.filter((m) => (m as { type: string }).type === 'client.event')).toHaveLength(
      1,
    )
    expect(admin.sent.filter((m) => (m as { type: string }).type === 'client.event')).toHaveLength(
      1,
    )
    expect(
      stranger.sent.filter((m) => (m as { type: string }).type === 'client.event'),
    ).toHaveLength(0)
  })
})

/**
 * 畸形入站消息与回执隔离（2026-10-01 全量审查）：
 * - P0-01 / P1-02：入站 WS 消息在运行时**没有任何形状校验**（server.ts 盲转型），
 *   缺字段的 `config.update` / `confirm.request` 会让处理链抛 TypeError；全仓没有
 *   `process.on('uncaughtException')` 兜底，异常逃出监听器 = 整个服务器退出。
 *   下面的用例就是按**真实攻击形状**（JSON 里干脆没有那个字段）构造的。
 * - P1-03：回执必须只投递给发起命令的那条网页连接，且伪造的 `result` 无效。
 */
describe('Hub · 畸形入站消息与回执隔离（P0-01 / P1-02 / P1-03）', () => {
  /** 真实攻击形状：服务器只做 `JSON.parse` + 盲转型，字段缺了也没人拦 */
  const webMessage = (raw: string): Parameters<Hub['handleWebMessage']>[1] =>
    JSON.parse(raw) as Parameters<Hub['handleWebMessage']>[1]
  const clientMessage = (raw: string): Parameters<Hub['handleClientMessage']>[1] =>
    JSON.parse(raw) as Parameters<Hub['handleClientMessage']>[1]

  it('config.update 缺 patch / patch 为 null 或数组：回 E_INVALID_PATCH，不抛错也不转发', async () => {
    const harness = await makeHub()
    await seedClient(harness, 'c1', 'u1')
    const client = harness.connectClient('c1')
    client.sent.length = 0
    const owner = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
    owner.sent.length = 0

    const cases = [
      '{"type":"config.update","requestId":"r1","clientId":"c1"}', // patch 字段整体缺失
      '{"type":"config.update","requestId":"r2","clientId":"c1","patch":null}',
      '{"type":"config.update","requestId":"r3","clientId":"c1","patch":["agent.tools.enabled"]}',
    ]
    for (const raw of cases) {
      expect(() => harness.hub.handleWebMessage(owner.conn, webMessage(raw))).not.toThrow()
      const result = owner.sent.at(-1) as { ok: boolean; error?: string }
      expect(result.ok).toBe(false)
      expect(result.error).toBe('E_INVALID_PATCH')
    }
    // 畸形帧一律不进转发链：客户端一条命令都没收到
    expect(client.sent).toHaveLength(0)
  })

  it('confirm.request 缺 request（或非纯对象）：丢弃不抛错，属主 / 管理员都收不到', async () => {
    const harness = await makeHub()
    await seedClient(harness, 'c1', 'u1')
    harness.connectClient('c1')
    const owner = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
    const admin = harness.connectWeb({ id: 'u-admin', username: 'root', role: 'admin' })
    owner.sent.length = admin.sent.length = 0

    for (const raw of [
      '{"type":"confirm.request"}', // 缺 request（旧代码在 message.request.sessionId 处崩）
      '{"type":"confirm.request","request":null}',
      '{"type":"confirm.request","request":[1,2]}',
    ]) {
      expect(() => harness.hub.handleClientMessage('c1', clientMessage(raw))).not.toThrow()
    }
    expect(owner.sent).toHaveLength(0)
    expect(admin.sent).toHaveLength(0)

    // 合法请求照常转发（守卫没有误伤正常路径）
    harness.hub.handleClientMessage('c1', {
      type: 'confirm.request',
      request: {
        confirmId: 'cf-ok',
        sessionId: 'center-1',
        toolName: 'run_command',
        input: {},
        createdAt: '2026-10-01T00:00:00.000Z',
        expiresAt: '2026-10-01T00:01:00.000Z',
      },
    })
    expect(
      owner.sent.filter((m) => (m as { type: string }).type === 'confirm.request'),
    ).toHaveLength(1)
  })

  it('伪造回执：另一台客户端（跨属主）猜中 requestId 发 result 不投递，真主回执照常送达', async () => {
    const harness = await makeHub()
    await seedClient(harness, 'c1', 'u1')
    await seedClient(harness, 'c2', 'u2')
    harness.connectClient('c1')
    harness.connectClient('c2')
    const owner = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
    owner.sent.length = 0

    harness.hub.handleWebMessage(owner.conn, {
      type: 'config.get',
      requestId: 'web-forge',
      clientId: 'c1',
    })
    // c2 猜中 requestId 发假回执 —— 旧实现按全局 requestId 取条目，会被原样投进 u1 的网页端
    harness.hub.handleClientMessage('c2', {
      type: 'result',
      requestId: 'web-forge',
      ok: true,
      data: { forged: true },
    })
    expect(owner.sent.filter((m) => (m as { type: string }).type === 'result')).toHaveLength(0)

    // 真主 c1 的回执照常送达
    harness.hub.handleClientMessage('c1', {
      type: 'result',
      requestId: 'web-forge',
      ok: true,
      data: { genuine: true },
    })
    const result = owner.sent.at(-1) as { ok: boolean; data?: unknown }
    expect(result.ok).toBe(true)
    expect(result.data).toEqual({ genuine: true })

    // 条目已结算：同一 requestId 的重复回执不再重复投递
    owner.sent.length = 0
    harness.hub.handleClientMessage('c1', {
      type: 'result',
      requestId: 'web-forge',
      ok: true,
      data: { replay: true },
    })
    expect(owner.sent).toHaveLength(0)
  })

  it('两条网页连接用相同 requestId 打同一台客户端：pending 互不覆盖，回执按命令顺序各归各', async () => {
    const harness = await makeHub()
    await seedClient(harness, 'c1', 'u1')
    const client = harness.connectClient('c1')
    client.sent.length = 0
    // 同一账号的两个页签（同一用户、两条连接）—— 旧实现两页都从 web-1 开始，pending 互相覆盖
    const tabA = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
    const tabB = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
    expect(tabA.id).not.toBe(tabB.id)
    tabA.sent.length = tabB.sent.length = 0

    for (const tab of [tabA, tabB]) {
      harness.hub.handleWebMessage(tab.conn, {
        type: 'session.list',
        requestId: 'web-1', // 两页签同名（旧实现下这是常态）
        clientId: 'c1',
      })
    }
    expect(client.sent).toHaveLength(2) // 两条命令都真的转发了，谁也没被覆盖

    harness.hub.handleClientMessage('c1', {
      type: 'result',
      requestId: 'web-1',
      ok: true,
      data: { tab: 'A' },
    })
    harness.hub.handleClientMessage('c1', {
      type: 'result',
      requestId: 'web-1',
      ok: true,
      data: { tab: 'B' },
    })
    expect(tabA.sent).toHaveLength(1)
    expect(tabB.sent).toHaveLength(1)
    expect((tabA.sent.at(-1) as { data?: unknown }).data).toEqual({ tab: 'A' })
    expect((tabB.sent.at(-1) as { data?: unknown }).data).toEqual({ tab: 'B' })
  })

  it('两条网页连接用相同 requestId 各自超时：只向自己的连接合成 E_CLIENT_TIMEOUT', async () => {
    vi.useFakeTimers()
    try {
      const harness = await makeHub()
      await seedClient(harness, 'c1', 'u1')
      harness.connectClient('c1')
      const tabA = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
      const tabB = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
      tabA.sent.length = tabB.sent.length = 0

      for (const tab of [tabA, tabB]) {
        harness.hub.handleWebMessage(tab.conn, {
          type: 'config.get',
          requestId: 'web-dup',
          clientId: 'c1',
        })
      }
      await vi.advanceTimersByTimeAsync(16_000)
      expect((tabA.sent.at(-1) as { error?: string }).error).toBe('E_CLIENT_TIMEOUT')
      expect((tabB.sent.at(-1) as { error?: string }).error).toBe('E_CLIENT_TIMEOUT')
      expect(tabA.sent).toHaveLength(1)
      expect(tabB.sent).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('Hub · 受限远程续跑（阶段 03 T03.6，docs/12 §6.6）', () => {
  const resumeStatus = (overrides: Partial<ClientStatus['center']> = {}): ClientStatus => ({
    ...STATUS,
    center: {
      ...STATUS.center,
      resumeJob: true,
      ...overrides,
    },
  })

  it('admin 可对他人设备的已授权会话发起续跑（管理员口径同其他命令），但不能跨绑定篡改', async () => {
    const { harness, clientSent, sessionId, admin } = await setupResume()
    harness.hub.handleWebMessage(admin.conn, {
      type: 'session.resumeJob',
      requestId: 'resume-admin',
      clientId: 'c1',
      sessionId,
      jobId: 'job-1',
    })
    expect(clientSent).toContainEqual({
      type: 'cmd',
      cmd: { kind: 'session.resumeJob', requestId: 'resume-admin', sessionId, jobId: 'job-1' },
    })
  })

  async function setupResume(
    options: {
      resumeCapability?: boolean
      allowRemoteSession?: boolean
      owner?: string
    } = {},
  ) {
    const harness = await makeHub()
    await seedClient(harness, 'c1', options.owner ?? 'u1')
    const sent: unknown[] = []
    const conn: ClientConn = {
      clientId: 'c1',
      send: (m) => sent.push(m),
      close: () => {},
    }
    harness.hub.registerClient(
      conn,
      resumeStatus({
        allowRemoteSession: options.allowRemoteSession ?? true,
        ...(options.resumeCapability === false ? { resumeJob: false } : {}),
      }),
    )
    const owner = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
    const admin = harness.connectWeb({ id: 'u-admin', username: 'root', role: 'admin' })
    // 用真实 session.create 建立属主记账：center- 会话归 u1 / c1
    owner.sent.length = 0
    harness.hub.handleWebMessage(owner.conn, {
      type: 'session.create',
      requestId: 'create-1',
      clientId: 'c1',
    })
    const created = owner.sent.at(-1) as { data: { sessionId: string } }
    sent.length = 0
    owner.sent.length = 0
    admin.sent.length = 0
    return { harness, clientSent: sent, conn, owner, admin, sessionId: created.data.sessionId }
  }

  it('属主对已授权 center- 会话发起续跑：转发 session.resumeJob 命令（只带 sessionId / jobId / requestId）', async () => {
    const { harness, clientSent, owner, sessionId } = await setupResume()
    harness.hub.handleWebMessage(owner.conn, {
      type: 'session.resumeJob',
      requestId: 'resume-1',
      clientId: 'c1',
      sessionId,
      jobId: 'job-1',
    })
    expect(clientSent).toContainEqual({
      type: 'cmd',
      cmd: {
        kind: 'session.resumeJob',
        requestId: 'resume-1',
        sessionId,
        jobId: 'job-1',
      },
    })
    // 回执按 requestId 转回发起网页；data 原样（新的 agentRequestId / sessionId / jobId）
    harness.hub.handleClientMessage('c1', {
      type: 'result',
      requestId: 'resume-1',
      ok: true,
      data: { agentRequestId: 'req-new-1', sessionId, jobId: 'job-1' },
    })
    const result = owner.sent.at(-1) as { ok: boolean; data: unknown }
    expect(result.ok).toBe(true)
    expect(result.data).toEqual({ agentRequestId: 'req-new-1', sessionId, jobId: 'job-1' })
  })

  it('重发同一 requestId（即使换了网页连接 = 断线重连）：回放原回执 replayed: true，不再下发第二次命令', async () => {
    const { harness, clientSent, owner, sessionId } = await setupResume()
    harness.hub.handleWebMessage(owner.conn, {
      type: 'session.resumeJob',
      requestId: 'resume-2',
      clientId: 'c1',
      sessionId,
      jobId: 'job-1',
    })
    expect(clientSent).toHaveLength(1)
    harness.hub.handleClientMessage('c1', {
      type: 'result',
      requestId: 'resume-2',
      ok: true,
      data: { agentRequestId: 'req-new-2', sessionId, jobId: 'job-1' },
    })
    // 模拟断线重连：新网页连接（同账号）用同一 requestId 重发
    const reconnected = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
    reconnected.sent.length = 0
    harness.hub.handleWebMessage(reconnected.conn, {
      type: 'session.resumeJob',
      requestId: 'resume-2',
      clientId: 'c1',
      sessionId,
      jobId: 'job-1',
    })
    expect(clientSent).toHaveLength(1)
    const replay = reconnected.sent.at(-1) as { ok: boolean; data: Record<string, unknown> }
    expect(replay.ok).toBe(true)
    expect(replay.data).toMatchObject({
      agentRequestId: 'req-new-2',
      sessionId,
      jobId: 'job-1',
      replayed: true,
    })
  })

  it('同一 requestId 的首次请求尚未回执时重发：回 E_BUSY，不下发第二条命令', async () => {
    const { harness, clientSent, owner, sessionId } = await setupResume()
    harness.hub.handleWebMessage(owner.conn, {
      type: 'session.resumeJob',
      requestId: 'resume-dup',
      clientId: 'c1',
      sessionId,
      jobId: 'job-1',
    })
    harness.hub.handleWebMessage(owner.conn, {
      type: 'session.resumeJob',
      requestId: 'resume-dup',
      clientId: 'c1',
      sessionId,
      jobId: 'job-1',
    })
    expect(clientSent).toHaveLength(1)
    expect(owner.sent.at(-1)).toMatchObject({ ok: false, error: 'E_BUSY' })
  })

  it('越权：陌生用户 → E_FORBIDDEN；跨会话（别人的会话 / 非 center- 会话）→ E_FORBIDDEN / E_INVALID_ARGUMENT', async () => {
    const { harness, clientSent, owner, sessionId } = await setupResume()
    const stranger = harness.connectWeb({ id: 'u2', username: 'u2', role: 'user' })
    stranger.sent.length = 0
    harness.hub.handleWebMessage(stranger.conn, {
      type: 'session.resumeJob',
      requestId: 'resume-stranger',
      clientId: 'c1',
      sessionId,
      jobId: 'job-1',
    })
    expect(stranger.sent.at(-1)).toMatchObject({ ok: false, error: 'E_FORBIDDEN' })

    // 跨会话：同一设备上另一个不属于该网页用户的会话（由 admin 创建并记账为 admin）
    const admin = harness.connectWeb({ id: 'u-admin', username: 'root', role: 'admin' })
    admin.sent.length = 0
    harness.hub.handleWebMessage(admin.conn, {
      type: 'session.create',
      requestId: 'create-admin',
      clientId: 'c1',
    })
    const adminSession = (admin.sent.at(-1) as { data: { sessionId: string } }).data.sessionId
    harness.hub.handleWebMessage(owner.conn, {
      type: 'session.resumeJob',
      requestId: 'resume-cross',
      clientId: 'c1',
      sessionId: adminSession,
      jobId: 'job-2',
    })
    expect(owner.sent.at(-1)).toMatchObject({ ok: false, error: 'E_FORBIDDEN' })

    // 非 center- 会话：直接拒绝
    harness.hub.handleWebMessage(owner.conn, {
      type: 'session.resumeJob',
      requestId: 'resume-local',
      clientId: 'c1',
      sessionId: 'quick',
      jobId: 'job-1',
    })
    expect(owner.sent.at(-1)).toMatchObject({ ok: false, error: 'E_INVALID_ARGUMENT' })

    // 跨设备：同一用户名下另一台设备 c2 上的会话，用 c1 的 clientId 发 → 属主记账 clientId 不符
    await seedClient(harness, 'c2', 'u1')
    const c2Sent: unknown[] = []
    harness.hub.registerClient(
      { clientId: 'c2', send: (m) => c2Sent.push(m), close: () => {} },
      resumeStatus(),
    )
    harness.hub.handleWebMessage(owner.conn, {
      type: 'session.create',
      requestId: 'create-c2',
      clientId: 'c2',
    })
    // 从 owner 发出的 create-c2 结果在 owner.sent 里（c2 的会话归 u1 / c2）
    const createdOnC2 = owner.sent.filter(
      (m) => (m as { requestId?: string }).requestId === 'create-c2',
    )
    expect(createdOnC2).toHaveLength(1)
    const c2SessionId = (createdOnC2[0] as { data: { sessionId: string } }).data.sessionId
    harness.hub.handleWebMessage(owner.conn, {
      type: 'session.resumeJob',
      requestId: 'resume-cross-device',
      clientId: 'c1',
      sessionId: c2SessionId,
      jobId: 'job-3',
    })
    expect(owner.sent.at(-1)).toMatchObject({ ok: false, error: 'E_FORBIDDEN' })
    expect(
      clientSent.filter(
        (m) => (m as { cmd?: { kind?: string } }).cmd?.kind === 'session.resumeJob',
      ),
    ).toHaveLength(0)
    expect(
      c2Sent.filter((m) => (m as { cmd?: { kind?: string } }).cmd?.kind === 'session.resumeJob'),
    ).toHaveLength(0)
  })

  it('旧客户端未声明 resumeJob 能力：回 E_UNSUPPORTED，不转发；关闭 allowRemoteSession：回 E_REMOTE_DISABLED', async () => {
    const legacy = await setupResume({ resumeCapability: false })
    legacy.harness.hub.handleWebMessage(legacy.owner.conn, {
      type: 'session.resumeJob',
      requestId: 'resume-legacy',
      clientId: 'c1',
      sessionId: legacy.sessionId,
      jobId: 'job-1',
    })
    expect(legacy.clientSent).toHaveLength(0)
    expect(legacy.owner.sent.at(-1)).toMatchObject({ ok: false, error: 'E_UNSUPPORTED' })

    const disabled = await setupResume({ allowRemoteSession: false })
    disabled.harness.hub.handleWebMessage(disabled.owner.conn, {
      type: 'session.resumeJob',
      requestId: 'resume-disabled',
      clientId: 'c1',
      sessionId: disabled.sessionId,
      jobId: 'job-1',
    })
    expect(disabled.clientSent).toHaveLength(0)
    expect(disabled.owner.sent.at(-1)).toMatchObject({ ok: false, error: 'E_REMOTE_DISABLED' })
  })

  it('客户端回执失败（E_JOB_STATE 待核对 / 状态陈旧）：不缓存失败回执，同 requestId 重试会再次转发', async () => {
    const { harness, clientSent, owner, sessionId } = await setupResume()
    harness.hub.handleWebMessage(owner.conn, {
      type: 'session.resumeJob',
      requestId: 'resume-state',
      clientId: 'c1',
      sessionId,
      jobId: 'job-1',
    })
    harness.hub.handleClientMessage('c1', {
      type: 'result',
      requestId: 'resume-state',
      ok: false,
      error: 'E_JOB_STATE',
    })
    expect(owner.sent.at(-1)).toMatchObject({ ok: false, error: 'E_JOB_STATE' })
    harness.hub.handleWebMessage(owner.conn, {
      type: 'session.resumeJob',
      requestId: 'resume-state',
      clientId: 'c1',
      sessionId,
      jobId: 'job-1',
    })
    expect(clientSent).toHaveLength(2)
  })

  it('旧客户端收到未知命令的容错不回归：前端仍读原 job 事件；resumeJob 回执缺 data 时不缓存', async () => {
    const { harness, clientSent, owner, sessionId } = await setupResume()
    harness.hub.handleWebMessage(owner.conn, {
      type: 'session.resumeJob',
      requestId: 'resume-empty',
      clientId: 'c1',
      sessionId,
      jobId: 'job-1',
    })
    harness.hub.handleClientMessage('c1', { type: 'result', requestId: 'resume-empty', ok: true })
    expect(owner.sent.at(-1)).toMatchObject({ ok: true })
    harness.hub.handleWebMessage(owner.conn, {
      type: 'session.resumeJob',
      requestId: 'resume-empty',
      clientId: 'c1',
      sessionId,
      jobId: 'job-1',
    })
    expect(clientSent).toHaveLength(2)
  })
})

describe('Hub · 语音中转（docs/12 §6.4）', () => {
  it('stt.transcribe / tts.synthesize 原样转发成 cmd 给目标客户端；result 按 requestId 转回网页端', async () => {
    const harness = await makeHub()
    await seedClient(harness, 'c1', 'u1')
    const client = harness.connectClient('c1')
    client.sent.length = 0
    const owner = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
    owner.sent.length = 0

    harness.hub.handleWebMessage(owner.conn, {
      type: 'stt.transcribe',
      requestId: 'web-v1',
      clientId: 'c1',
      audioBase64: 'QUBB',
      mime: 'audio/webm;codecs=opus',
    })
    harness.hub.handleWebMessage(owner.conn, {
      type: 'tts.synthesize',
      requestId: 'web-v2',
      clientId: 'c1',
      text: '你好，世界',
    })
    expect(client.sent).toEqual([
      {
        type: 'cmd',
        cmd: {
          kind: 'stt.transcribe',
          requestId: 'web-v1',
          audioBase64: 'QUBB',
          mime: 'audio/webm;codecs=opus',
        },
      },
      {
        type: 'cmd',
        cmd: { kind: 'tts.synthesize', requestId: 'web-v2', text: '你好，世界' },
      },
    ])

    // 客户端回执：成功带转写文本、失败带错误码，都按 requestId 转回发起的网页连接
    harness.hub.handleClientMessage('c1', {
      type: 'result',
      requestId: 'web-v1',
      ok: true,
      data: { text: '识别文本' },
    })
    harness.hub.handleClientMessage('c1', {
      type: 'result',
      requestId: 'web-v2',
      ok: false,
      error: 'E_VOICE_NOT_CONFIGURED',
    })
    expect(owner.sent).toEqual([
      { type: 'result', requestId: 'web-v1', ok: true, data: { text: '识别文本' } },
      { type: 'result', requestId: 'web-v2', ok: false, error: 'E_VOICE_NOT_CONFIGURED' },
    ])
  })

  it('拒绝路径与既有命令一致：非属主 E_FORBIDDEN、未登记 E_CLIENT_NOT_FOUND、离线 E_CLIENT_OFFLINE', async () => {
    const harness = await makeHub()
    await seedClient(harness, 'c1', 'u1')
    harness.connectClient('c1')
    const stranger = harness.connectWeb({ id: 'u2', username: 'u2', role: 'user' })
    const owner = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })

    harness.hub.handleWebMessage(stranger.conn, {
      type: 'tts.synthesize',
      requestId: 'web-v3',
      clientId: 'c1',
      text: '你好',
    })
    expect((stranger.sent.at(-1) as { error?: string }).error).toBe('E_FORBIDDEN')

    harness.hub.handleWebMessage(owner.conn, {
      type: 'stt.transcribe',
      requestId: 'web-v4',
      clientId: 'ghost',
      audioBase64: 'QUBB',
      mime: 'audio/webm',
    })
    expect((owner.sent.at(-1) as { error?: string }).error).toBe('E_CLIENT_NOT_FOUND')

    await seedClient(harness, 'c2', 'u1')
    harness.hub.handleWebMessage(owner.conn, {
      type: 'tts.synthesize',
      requestId: 'web-v5',
      clientId: 'c2',
      text: '你好',
    })
    expect((owner.sent.at(-1) as { error?: string }).error).toBe('E_CLIENT_OFFLINE')
  })

  it('语音命令的待回执超时放宽到 60s：15s 不合成超时，60s 后才报 E_CLIENT_TIMEOUT', async () => {
    vi.useFakeTimers()
    try {
      const harness = await makeHub()
      await seedClient(harness, 'c1', 'u1')
      harness.connectClient('c1')
      const owner = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
      owner.sent.length = 0
      harness.hub.handleWebMessage(owner.conn, {
        type: 'stt.transcribe',
        requestId: 'web-v6',
        clientId: 'c1',
        audioBase64: 'QUBB',
        mime: 'audio/webm',
      })
      // 15s（普通命令的超时点）不合成超时：客户端调本机 provider 是 30s 级耗时
      await vi.advanceTimersByTimeAsync(16_000)
      expect(owner.sent.filter((m) => (m as { type: string }).type === 'result')).toHaveLength(0)
      // 60s 后仍未回执才合成 E_CLIENT_TIMEOUT，不让请求悬死
      await vi.advanceTimersByTimeAsync(45_000)
      const result = owner.sent.at(-1) as { ok: boolean; error?: string }
      expect(result.ok).toBe(false)
      expect(result.error).toBe('E_CLIENT_TIMEOUT')
    } finally {
      vi.useRealTimers()
    }
  })
})

/**
 * 文件下发（`file.send`，本轮 docs/12 §5）。
 *
 * 这是**唯一一条会往用户磁盘写东西**的下行命令，因此除了转发本身，必须钉住两条拒绝：
 * 文件不存在（已过期 / 已删）、以及「把别人上传的文件推给我名下的设备」。
 */
describe('Aurora Center · 文件下发（file.send）', () => {
  /** 带 fileLookup 的 hub：`files` 是 fileId → 归属客户端名 */
  async function makeFileHub(files: Record<string, string>): Promise<Harness> {
    const dir = await mkdtemp(join(tmpdir(), 'aurora-center-hub-files-'))
    const clients = new ClientRegistry({ dataDir: dir })
    await clients.init()
    const hub = new Hub({
      clients,
      usernameOf: (id) => `user-${id}`,
      serverVersion: () => '0.0.0-test',
      fileLookup: (fileId) => {
        const source = files[fileId]
        return source === undefined
          ? undefined
          : { clientId: source, name: `${fileId}.bin`, size: 42 }
      },
    })
    return {
      hub,
      clients,
      connectClient(clientId) {
        const sent: unknown[] = []
        const conn: ClientConn = { clientId, send: (m) => sent.push(m), close: () => {} }
        hub.registerClient(conn, STATUS)
        return { sent, conn }
      },
      connectWeb(user) {
        webConnSeq += 1
        const sent: unknown[] = []
        const conn: WebConn = { id: `w-${webConnSeq}`, user, send: (m) => sent.push(m) }
        hub.registerWeb(conn)
        return { id: conn.id, sent, conn }
      },
    }
  }

  it('服务器补齐 name/size 后转发（客户端不必自己 HEAD）', async () => {
    const harness = await makeFileHub({ 'f-1': 'c1' })
    await seedClient(harness, 'c1', 'u1')
    const target = harness.connectClient('c1')
    target.sent.length = 0
    const web = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
    web.sent.length = 0

    harness.hub.handleWebMessage(web.conn, {
      type: 'file.send',
      requestId: 'fs-1',
      clientId: 'c1',
      fileId: 'f-1',
    })
    expect(target.sent.at(-1)).toMatchObject({
      type: 'cmd',
      cmd: { kind: 'file.send', requestId: 'fs-1', fileId: 'f-1', name: 'f-1.bin', size: 42 },
    })
  })

  it('文件不存在（已过期 / 已删）：直接回 E_NOT_FOUND，不下发命令', async () => {
    const harness = await makeFileHub({})
    await seedClient(harness, 'c1', 'u1')
    const target = harness.connectClient('c1')
    target.sent.length = 0
    const web = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
    web.sent.length = 0

    harness.hub.handleWebMessage(web.conn, {
      type: 'file.send',
      requestId: 'fs-2',
      clientId: 'c1',
      fileId: 'missing',
    })
    expect(web.sent.at(-1)).toMatchObject({
      type: 'result',
      requestId: 'fs-2',
      ok: false,
      error: 'E_NOT_FOUND',
    })
    expect(target.sent).toEqual([])
  })

  it('跨租户：把我名下的文件推给别人的设备 → E_FORBIDDEN；推给自己名下另一台可以', async () => {
    const harness = await makeFileHub({ 'f-mine': 'c1', 'f-theirs': 'c9' })
    await seedClient(harness, 'c1', 'u1')
    await seedClient(harness, 'c2', 'u1')
    await seedClient(harness, 'c9', 'u2')
    harness.connectClient('c1')
    const target = harness.connectClient('c2')
    target.sent.length = 0
    const web = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
    web.sent.length = 0

    // 别人的客户端上传的文件：即使我想推给我自己的设备也不许（跨租户读）
    harness.hub.handleWebMessage(web.conn, {
      type: 'file.send',
      requestId: 'fs-3',
      clientId: 'c2',
      fileId: 'f-theirs',
    })
    expect(web.sent.at(-1)).toMatchObject({ ok: false, error: 'E_FORBIDDEN' })
    expect(target.sent).toEqual([])

    // 同一账号下 c1 → c2 的转发是允许的（文件来源也是我的）
    harness.hub.handleWebMessage(web.conn, {
      type: 'file.send',
      requestId: 'fs-4',
      clientId: 'c2',
      fileId: 'f-mine',
    })
    expect(target.sent.at(-1)).toMatchObject({ cmd: { kind: 'file.send', requestId: 'fs-4' } })
  })
})

/**
 * 网页端随消息发的图片附件（`session.input.attachments`，2026-10-18，docs/12 §5）。
 *
 * 客户端只负责"下载 + 交给模型"，校验全部由服务器在转发前做完：数量上限、文件存在、
 * 归属就是目标客户端、单张 ≤ 8 MiB、目标客户端能力位为真。任何一条不满足整条拒绝
 * （不进 pending、不下发 cmd），网页端拿到的失败原因必须可读。
 */
describe('Aurora Center · 消息附件（session.input.attachments）', () => {
  /** fileId → 暂存文件记录（与 server.ts 的 fileLookup 返回形状一致） */
  interface StoredFile {
    clientId: string
    name: string
    size: number
  }

  /** 支持附件的客户端快照（hello / status 都会带这个能力位） */
  const ATTACH_CAPABLE: ClientStatus = {
    ...STATUS,
    center: { ...STATUS.center, inputAttachments: true },
  }

  /** 带 fileLookup 的 hub：附件校验与 `file.send` 共用同一份索引 */
  async function makeAttachmentHub(files: Record<string, StoredFile>) {
    const dir = await mkdtemp(join(tmpdir(), 'aurora-center-hub-attach-'))
    const clients = new ClientRegistry({ dataDir: dir })
    await clients.init()
    const hub = new Hub({
      clients,
      usernameOf: (id) => `user-${id}`,
      serverVersion: () => '0.0.0-test',
      fileLookup: (fileId) => files[fileId],
    })
    return {
      hub,
      clients,
      connectClient(clientId: string, status: ClientStatus = STATUS) {
        const sent: unknown[] = []
        const conn: ClientConn = { clientId, send: (m) => sent.push(m), close: () => {} }
        hub.registerClient(conn, status)
        return { sent, conn }
      },
      connectWeb(user: { id: string; username: string; role: 'admin' | 'user' }) {
        webConnSeq += 1
        const sent: unknown[] = []
        const conn: WebConn = { id: `w-${webConnSeq}`, user, send: (m) => sent.push(m) }
        hub.registerWeb(conn)
        return { id: conn.id, sent, conn }
      },
    }
  }

  it('合法附件：去重、保持顺序，服务器补齐 name 后转发；回执按 requestId 转回网页端', async () => {
    const harness = await makeAttachmentHub({
      'f-1': { clientId: 'c1', name: '截图一.png', size: 1024 },
      'f-2': { clientId: 'c1', name: '截图二.png', size: 2048 },
    })
    await seedClient(harness, 'c1', 'u1')
    const target = harness.connectClient('c1', ATTACH_CAPABLE)
    target.sent.length = 0
    const web = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
    web.sent.length = 0

    harness.hub.handleWebMessage(web.conn, {
      type: 'session.input',
      requestId: 'si-1',
      clientId: 'c1',
      sessionId: 'center-abc',
      text: '看看这两张图',
      // 重复的 f-2 只保留第一次出现；顺序按网页端给的来
      attachments: ['f-2', 'f-1', 'f-2'],
    })
    expect(target.sent).toEqual([
      {
        type: 'cmd',
        cmd: {
          kind: 'session.input',
          requestId: 'si-1',
          sessionId: 'center-abc',
          text: '看看这两张图',
          attachments: [
            { fileId: 'f-2', name: '截图二.png' },
            { fileId: 'f-1', name: '截图一.png' },
          ],
        },
      },
    ])
    expect(web.sent).toEqual([])

    harness.hub.handleClientMessage('c1', {
      type: 'result',
      requestId: 'si-1',
      ok: true,
      data: { agentRequestId: 'req-9' },
    })
    expect(web.sent).toEqual([
      { type: 'result', requestId: 'si-1', ok: true, data: { agentRequestId: 'req-9' } },
    ])
  })

  it('不带附件的 session.input 形状不变（cmd 里不出现 attachments）', async () => {
    const harness = await makeAttachmentHub({})
    await seedClient(harness, 'c1', 'u1')
    const target = harness.connectClient('c1')
    target.sent.length = 0
    const web = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
    web.sent.length = 0

    harness.hub.handleWebMessage(web.conn, {
      type: 'session.input',
      requestId: 'si-plain',
      clientId: 'c1',
      sessionId: 'center-plain',
      text: '纯文本消息',
    })
    // toEqual：多出 attachments 键（哪怕是空数组）都会被抓住
    expect(target.sent).toEqual([
      {
        type: 'cmd',
        cmd: {
          kind: 'session.input',
          requestId: 'si-plain',
          sessionId: 'center-plain',
          text: '纯文本消息',
        },
      },
    ])
  })

  it('未知 / 跨客户端 / 超大小 / 超数量：整条拒绝且不下发', async () => {
    const harness = await makeAttachmentHub({
      'f-mine': { clientId: 'c1', name: 'mine.png', size: 1024 },
      'f-theirs': { clientId: 'c9', name: 'theirs.png', size: 1024 },
      'f-big': { clientId: 'c1', name: 'big.png', size: CENTER_INPUT_IMAGE_MAX_BYTES + 1 },
    })
    await seedClient(harness, 'c1', 'u1')
    await seedClient(harness, 'c9', 'u2')
    const target = harness.connectClient('c1', ATTACH_CAPABLE)
    target.sent.length = 0
    const web = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
    web.sent.length = 0

    const send = (requestId: string, attachments: unknown): void => {
      harness.hub.handleWebMessage(web.conn, {
        type: 'session.input',
        requestId,
        clientId: 'c1',
        sessionId: 'center-reject',
        text: '带图',
        attachments,
      } as unknown as Parameters<typeof harness.hub.handleWebMessage>[1])
    }

    // 已过期 / 已删：E_NOT_FOUND
    send('si-missing', ['missing'])
    expect(web.sent.at(-1)).toMatchObject({
      requestId: 'si-missing',
      ok: false,
      error: 'E_NOT_FOUND',
    })

    // 文件来源不是目标客户端（别人的暂存文件）：E_FORBIDDEN
    send('si-theirs', ['f-theirs'])
    expect(web.sent.at(-1)).toMatchObject({
      requestId: 'si-theirs',
      ok: false,
      error: 'E_FORBIDDEN',
    })

    // 单张超过 8 MiB：E_INVALID_ARGUMENT
    send('si-big', ['f-big'])
    expect(web.sent.at(-1)).toMatchObject({
      requestId: 'si-big',
      ok: false,
      error: 'E_INVALID_ARGUMENT',
    })

    // 去重后仍超过上限（5 张）：E_INVALID_ARGUMENT
    const tooMany = Array.from(
      { length: CENTER_INPUT_ATTACHMENT_LIMIT + 1 },
      (_, index) => `f-${index}`,
    )
    send('si-many', tooMany)
    expect(web.sent.at(-1)).toMatchObject({
      requestId: 'si-many',
      ok: false,
      error: 'E_INVALID_ARGUMENT',
    })

    // 畸形帧（attachments 不是字符串数组）：同一码拒绝，不半截放行
    send('si-malformed', 'f-mine')
    expect(web.sent.at(-1)).toMatchObject({
      requestId: 'si-malformed',
      ok: false,
      error: 'E_INVALID_ARGUMENT',
    })

    // 被拒的命令一条都没到客户端，也不留 pending
    expect(target.sent).toEqual([])
    harness.hub.handleClientMessage('c1', {
      type: 'result',
      requestId: 'si-missing',
      ok: true,
      data: { agentRequestId: 'req-x' },
    })
    expect(web.sent.filter((m) => (m as { type: string }).type === 'result')).toHaveLength(5)
  })

  it('恰好 5 张、单张恰好 8 MiB 的边界值放行', async () => {
    const files: Record<string, StoredFile> = {}
    for (let index = 0; index < CENTER_INPUT_ATTACHMENT_LIMIT - 1; index += 1) {
      files[`f-${index}`] = { clientId: 'c1', name: `图${index}.png`, size: 1024 }
    }
    files['f-edge'] = {
      clientId: 'c1',
      name: 'edge.png',
      size: CENTER_INPUT_IMAGE_MAX_BYTES,
    }
    const harness = await makeAttachmentHub(files)
    await seedClient(harness, 'c1', 'u1')
    const target = harness.connectClient('c1', ATTACH_CAPABLE)
    target.sent.length = 0
    const web = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
    web.sent.length = 0

    harness.hub.handleWebMessage(web.conn, {
      type: 'session.input',
      requestId: 'si-edge',
      clientId: 'c1',
      sessionId: 'center-edge',
      text: '边界',
      attachments: [
        'f-edge',
        ...Array.from({ length: CENTER_INPUT_ATTACHMENT_LIMIT - 1 }, (_, index) => `f-${index}`),
      ],
    })
    const cmd = target.sent.at(-1) as {
      cmd: { attachments?: Array<{ fileId: string; name: string }> }
    }
    expect(cmd.cmd.attachments).toHaveLength(CENTER_INPUT_ATTACHMENT_LIMIT)
    expect(cmd.cmd.attachments?.[0]).toEqual({ fileId: 'f-edge', name: 'edge.png' })
  })

  it('目标客户端能力位为假（旧 hello 缺省）：E_UNSUPPORTED，不下发', async () => {
    const harness = await makeAttachmentHub({
      'f-1': { clientId: 'c1', name: 'a.png', size: 1024 },
    })
    await seedClient(harness, 'c1', 'u1')
    // STATUS 没有 center.inputAttachments —— 与旧客户端一致
    const target = harness.connectClient('c1')
    target.sent.length = 0
    const web = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
    web.sent.length = 0

    harness.hub.handleWebMessage(web.conn, {
      type: 'session.input',
      requestId: 'si-old',
      clientId: 'c1',
      sessionId: 'center-old',
      text: '带图',
      attachments: ['f-1'],
    })
    expect(web.sent.at(-1)).toMatchObject({
      requestId: 'si-old',
      ok: false,
      error: 'E_UNSUPPORTED',
    })
    expect(target.sent).toEqual([])

    // 不带附件的消息不受能力位影响（旧客户端仍能正常对话）
    harness.hub.handleWebMessage(web.conn, {
      type: 'session.input',
      requestId: 'si-old-plain',
      clientId: 'c1',
      sessionId: 'center-old',
      text: '纯文本',
    })
    expect(target.sent.at(-1)).toMatchObject({
      cmd: { kind: 'session.input', requestId: 'si-old-plain' },
    })
  })

  it('带附件的 session.input 待回执超时放宽到 5 分钟（客户端下载多图，15s 会误判）', async () => {
    vi.useFakeTimers()
    try {
      const harness = await makeAttachmentHub({
        'f-1': { clientId: 'c1', name: 'a.png', size: 1024 },
      })
      await seedClient(harness, 'c1', 'u1')
      harness.connectClient('c1', ATTACH_CAPABLE)
      const web = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
      web.sent.length = 0
      harness.hub.handleWebMessage(web.conn, {
        type: 'session.input',
        requestId: 'si-slow',
        clientId: 'c1',
        sessionId: 'center-slow',
        text: '带图',
        attachments: ['f-1'],
      })
      // 16s（普通命令的超时点）不合成超时：客户端还在下载图片
      await vi.advanceTimersByTimeAsync(16_000)
      expect(web.sent.filter((m) => (m as { type: string }).type === 'result')).toHaveLength(0)
      // 接近 5 分钟时仍不超时
      await vi.advanceTimersByTimeAsync(5 * 60_000 - 16_000 - 1)
      expect(web.sent.filter((m) => (m as { type: string }).type === 'result')).toHaveLength(0)
      // 5 分钟后仍未回执才合成 E_CLIENT_TIMEOUT，不让请求悬死
      await vi.advanceTimersByTimeAsync(2)
      expect(web.sent.at(-1)).toMatchObject({ ok: false, error: 'E_CLIENT_TIMEOUT' })
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('Hub · 插件侧栏面板中继（docs/12 §6.5）', () => {
  const PLUGIN_STATUS: ClientStatus = {
    ...STATUS,
    plugins: [
      {
        id: 'com.example.hello',
        name: 'Hello',
        version: '1.0.0',
        panels: [
          { id: 'board', title: '看板', icon: 'ListChecks', kind: 'schema' },
          { id: 'info', title: '页面', kind: 'page', entry: 'ui/page.html' },
        ],
      },
    ],
  }

  async function setup(): Promise<{
    harness: Harness
    client: { sent: unknown[]; conn: ClientConn }
    owner: { id: string; sent: unknown[]; conn: WebConn }
    admin: { id: string; sent: unknown[]; conn: WebConn }
  }> {
    const harness = await makeHub()
    await seedClient(harness, 'c1', 'u1')
    const client = harness.connectClient('c1')
    harness.hub.handleClientMessage('c1', { type: 'status', status: PLUGIN_STATUS })
    const owner = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
    const admin = harness.connectWeb({ id: 'u-admin', username: 'root', role: 'admin' })
    client.sent.length = 0
    owner.sent.length = 0
    admin.sent.length = 0
    return { harness, client, owner, admin }
  }

  const messageOf = (sent: unknown[], type: string): unknown[] =>
    sent.filter((item) => (item as { type?: string }).type === type)

  it('调用转发给目标客户端，回执按 requestId 回到发起页签', async () => {
    const { harness, client, owner } = await setup()
    harness.hub.handleWebMessage(owner.conn, {
      type: 'plugin.panelData',
      requestId: 'p-1',
      clientId: 'c1',
      pluginId: 'com.example.hello',
      panelId: 'board',
      method: 'submit',
      params: { a: 1 },
      values: { name: 'x' },
    })
    const cmd = (client.sent.at(-1) as { cmd: { kind: string; requestId: string } }).cmd
    expect(cmd).toMatchObject({
      kind: 'plugin.panelData',
      requestId: 'p-1',
      pluginId: 'com.example.hello',
      panelId: 'board',
      method: 'submit',
      params: { a: 1 },
      values: { name: 'x' },
    })
    harness.hub.handleClientMessage('c1', {
      type: 'result',
      requestId: cmd.requestId,
      ok: true,
      data: { toast: '已保存' },
    })
    expect(messageOf(owner.sent, 'result').at(-1)).toMatchObject({
      requestId: 'p-1',
      ok: true,
      data: { toast: '已保存' },
    })
  })

  it('授权只认设备属主：管理员也拿不到别人设备的面板（E_FORBIDDEN）', async () => {
    const { harness, client, admin } = await setup()
    harness.hub.handleWebMessage(admin.conn, {
      type: 'plugin.panelData',
      requestId: 'p-admin',
      clientId: 'c1',
      pluginId: 'com.example.hello',
      panelId: 'board',
    })
    expect(admin.sent.at(-1)).toMatchObject({ ok: false, error: 'E_FORBIDDEN' })
    expect(client.sent).toHaveLength(0)
  })

  it('目录里没有的面板拒绝；旧客户端没有 plugins 字段回 E_UNSUPPORTED', async () => {
    const { harness, client, owner } = await setup()
    harness.hub.handleWebMessage(owner.conn, {
      type: 'plugin.panelData',
      requestId: 'p-missing',
      clientId: 'c1',
      pluginId: 'com.example.hello',
      panelId: 'ghost',
    })
    expect(owner.sent.at(-1)).toMatchObject({ ok: false, error: 'E_PANEL_NOT_FOUND' })

    // 新客户端重报不带 plugins 的快照（旧版本 / 闸门关闭）
    harness.hub.handleClientMessage('c1', { type: 'status', status: STATUS })
    harness.hub.handleWebMessage(owner.conn, {
      type: 'plugin.panelData',
      requestId: 'p-unsupported',
      clientId: 'c1',
      pluginId: 'com.example.hello',
      panelId: 'board',
    })
    expect(owner.sent.at(-1)).toMatchObject({ ok: false, error: 'E_UNSUPPORTED' })
    expect(client.sent).toHaveLength(0)
  })

  it('离线设备回 E_CLIENT_OFFLINE，且不下发命令', async () => {
    const { harness, owner } = await setup()
    harness.hub.removeClient('c1')
    harness.hub.handleWebMessage(owner.conn, {
      type: 'plugin.panelData',
      requestId: 'p-offline',
      clientId: 'c1',
      pluginId: 'com.example.hello',
      panelId: 'board',
    })
    expect(owner.sent.at(-1)).toMatchObject({ ok: false, error: 'E_CLIENT_OFFLINE' })
  })

  it('订阅按网页连接 refcount：首订阅才下发，最后一个退订才停推', async () => {
    const { harness, client, owner } = await setup()
    const second = harness.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
    second.sent.length = 0

    harness.hub.handleWebMessage(owner.conn, {
      type: 'plugin.subscribe',
      requestId: 'sub-1',
      clientId: 'c1',
      pluginId: 'com.example.hello',
      panelId: 'board',
    })
    expect(owner.sent.at(-1)).toMatchObject({ type: 'result', requestId: 'sub-1', ok: true })
    expect(client.sent.at(-1)).toMatchObject({
      cmd: { kind: 'plugin.subscribe', pluginId: 'com.example.hello', panelId: 'board' },
    })
    expect(messageOf(client.sent, 'cmd')).toHaveLength(1)

    // 同一用户的第二个页签重复订阅：本地回执，但不重复下发
    harness.hub.handleWebMessage(second.conn, {
      type: 'plugin.subscribe',
      requestId: 'sub-2',
      clientId: 'c1',
      pluginId: 'com.example.hello',
      panelId: 'board',
    })
    expect(second.sent.at(-1)).toMatchObject({ ok: true })
    expect(messageOf(client.sent, 'cmd')).toHaveLength(1)

    // 只退订一个页签：引用未归零，不下发 unsubscribe
    harness.hub.handleWebMessage(owner.conn, {
      type: 'plugin.unsubscribe',
      requestId: 'unsub-1',
      clientId: 'c1',
      pluginId: 'com.example.hello',
      panelId: 'board',
    })
    expect(messageOf(client.sent, 'cmd')).toHaveLength(1)

    // 第二个页签也退订：归零，下发 unsubscribe
    harness.hub.handleWebMessage(second.conn, {
      type: 'plugin.unsubscribe',
      requestId: 'unsub-2',
      clientId: 'c1',
      pluginId: 'com.example.hello',
      panelId: 'board',
    })
    expect(client.sent.at(-1)).toMatchObject({ cmd: { kind: 'plugin.unsubscribe' } })
  })

  it('事件只投给订阅了该面板的属主页签（管理员非属主收不到）', async () => {
    const { harness, owner, admin } = await setup()
    harness.hub.handleWebMessage(owner.conn, {
      type: 'plugin.subscribe',
      requestId: 'sub',
      clientId: 'c1',
      pluginId: 'com.example.hello',
      panelId: 'board',
    })
    owner.sent.length = 0
    admin.sent.length = 0

    harness.hub.handleClientMessage('c1', {
      type: 'plugin.event',
      pluginId: 'com.example.hello',
      panelId: 'board',
      event: 'tick',
      payload: { count: 3 },
    })
    expect(owner.sent.at(-1)).toMatchObject({
      type: 'plugin.event',
      clientId: 'c1',
      pluginId: 'com.example.hello',
      panelId: 'board',
      event: 'tick',
      payload: { count: 3 },
    })
    expect(messageOf(admin.sent, 'plugin.event')).toHaveLength(0)

    // 退出订阅后不再收
    harness.hub.handleWebMessage(owner.conn, {
      type: 'plugin.unsubscribe',
      requestId: 'unsub',
      clientId: 'c1',
      pluginId: 'com.example.hello',
      panelId: 'board',
    })
    owner.sent.length = 0
    harness.hub.handleClientMessage('c1', {
      type: 'plugin.event',
      pluginId: 'com.example.hello',
      panelId: 'board',
      event: 'tick',
    })
    expect(messageOf(owner.sent, 'plugin.event')).toHaveLength(0)
  })

  it('客户端重连时按网页端现存订阅补发 plugin.subscribe', async () => {
    const { harness, owner } = await setup()
    harness.hub.handleWebMessage(owner.conn, {
      type: 'plugin.subscribe',
      requestId: 'sub',
      clientId: 'c1',
      pluginId: 'com.example.hello',
      panelId: 'board',
    })
    // 模拟重连：同一 clientId 注册新连接
    const sent: unknown[] = []
    harness.hub.registerClient(
      { clientId: 'c1', send: (m) => sent.push(m), close: () => {} },
      PLUGIN_STATUS,
    )
    expect(sent.at(-1)).toMatchObject({
      cmd: { kind: 'plugin.subscribe', pluginId: 'com.example.hello', panelId: 'board' },
    })
  })

  it('网页断开时退订并通知客户端停推', async () => {
    const { harness, client, owner } = await setup()
    harness.hub.handleWebMessage(owner.conn, {
      type: 'plugin.subscribe',
      requestId: 'sub',
      clientId: 'c1',
      pluginId: 'com.example.hello',
      panelId: 'board',
    })
    client.sent.length = 0
    harness.hub.removeWeb(owner.id)
    expect(client.sent.at(-1)).toMatchObject({ cmd: { kind: 'plugin.unsubscribe' } })
  })
})

/**
 * 鸿蒙遥控台接入（docs/12 §15）：web.hello 连接标识、待办快照、推送钩子路由、
 * REST 快捷批复通道。推送断言用假 notify 收集（偏好 / 限速在 PushService 单测里）。
 */
describe('Hub · 鸿蒙遥控台接入（docs/12 §15）', () => {
  interface PushHarness {
    hub: Hub
    clients: ClientRegistry
    pushed: Array<{ userIds: string[]; notification: PushNotification }>
    connectClient(clientId: string): { sent: unknown[]; conn: ClientConn }
    connectWeb(user: { id: string; username: string; role: 'admin' | 'user' }): {
      id: string
      sent: unknown[]
      conn: WebConn
    }
  }

  let pushWebSeq = 0

  async function makePushHub(): Promise<PushHarness> {
    const dir = await mkdtemp(join(tmpdir(), 'aurora-center-hub-push-'))
    const clients = new ClientRegistry({ dataDir: dir })
    await clients.init()
    const pushed: Array<{ userIds: string[]; notification: PushNotification }> = []
    const hub = new Hub({
      clients,
      usernameOf: (id) => id,
      serverVersion: () => '0.0.0-test',
      push: { notify: (userIds, notification) => pushed.push({ userIds, notification }) },
      pushRecipients: (clientId) => {
        const owner = clients.get(clientId)?.ownerUserId
        return owner === undefined ? ['u-admin'] : [owner, 'u-admin']
      },
    })
    return {
      hub,
      clients,
      pushed,
      connectClient(clientId) {
        const sent: unknown[] = []
        const conn: ClientConn = { clientId, send: (m) => sent.push(m), close: () => {} }
        hub.registerClient(conn, STATUS)
        return { sent, conn }
      },
      connectWeb(user) {
        pushWebSeq += 1
        const sent: unknown[] = []
        const conn: WebConn = { id: `pw-${pushWebSeq}`, user, send: (m) => sent.push(m) }
        hub.registerWeb(conn)
        return { id: conn.id, sent, conn }
      },
    }
  }

  const CONFIRM_REQUEST = {
    confirmId: 'cf-1',
    sessionId: 'center-s1',
    toolName: 'run_command',
    input: { command: 'echo hi' },
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  }

  const ASK_REQUEST = {
    requestId: 'ask-1',
    sessionId: 'center-s1',
    question: '选哪个目录？',
    multiSelect: false,
    expiresAt: Date.now() + 180_000,
  }

  it('web.hello 把连接标成 harmony；未知取值忽略', async () => {
    const h = await makePushHub()
    const web = h.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
    expect(web.conn.clientKind).toBeUndefined()
    h.hub.handleWebMessage(web.conn, { type: 'web.hello', client: 'harmony', appVersion: '1.0.0' })
    expect(web.conn.clientKind).toBe('harmony')
    h.hub.handleWebMessage(web.conn, { type: 'web.hello', client: 'bogus' as 'harmony' })
    expect(web.conn.clientKind).toBe('harmony')
  })

  it('待办快照：属主 / 管理员可见，陌生人空；clientId 过滤与越权拒绝', async () => {
    const h = await makePushHub()
    await seedClient(h, 'c1', 'u1')
    h.connectClient('c1')
    h.hub.handleClientMessage('c1', { type: 'confirm.request', request: CONFIRM_REQUEST })
    h.hub.handleClientMessage('c1', { type: 'ask.request', request: ASK_REQUEST })

    const owner = h.hub.pendingSnapshot({ id: 'u1', role: 'user' })
    expect(owner.ok).toBe(true)
    if (owner.ok) {
      expect(owner.snapshot.confirms).toHaveLength(1)
      expect(owner.snapshot.confirms[0]?.request.confirmId).toBe('cf-1')
      expect(owner.snapshot.asks).toHaveLength(1)
    }
    const admin = h.hub.pendingSnapshot({ id: 'u-admin', role: 'admin' })
    expect(admin.ok && admin.snapshot.confirms.length === 1).toBe(true)
    const stranger = h.hub.pendingSnapshot({ id: 'u2', role: 'user' })
    expect(stranger.ok && stranger.snapshot.confirms.length === 0).toBe(true)
    expect(h.hub.pendingSnapshot({ id: 'u2', role: 'user' }, 'c1')).toMatchObject({
      ok: false,
      error: 'E_FORBIDDEN',
    })
    expect(h.hub.pendingSnapshot({ id: 'u1', role: 'user' }, 'nope')).toMatchObject({
      ok: false,
      error: 'E_CLIENT_NOT_FOUND',
    })
    const filtered = h.hub.pendingSnapshot({ id: 'u1', role: 'user' }, 'c1')
    expect(filtered.ok && filtered.snapshot.asks.length === 1).toBe(true)
  })

  it('确认卡批复后从快照摘除；过期项清扫；客户端断开清空', async () => {
    const h = await makePushHub()
    await seedClient(h, 'c1', 'u1')
    const client = h.connectClient('c1')
    const owner = h.connectWeb({ id: 'u1', username: 'u1', role: 'user' })
    h.hub.handleClientMessage('c1', { type: 'confirm.request', request: CONFIRM_REQUEST })
    h.hub.handleWebMessage(owner.conn, {
      type: 'confirm.resolve',
      requestId: 'r1',
      clientId: 'c1',
      confirmId: 'cf-1',
      approved: true,
    })
    const after = h.hub.pendingSnapshot({ id: 'u1', role: 'user' })
    expect(after.ok && after.snapshot.confirms.length === 0).toBe(true)
    // 过期确认卡不进快照
    h.hub.handleClientMessage('c1', {
      type: 'confirm.request',
      request: {
        ...CONFIRM_REQUEST,
        confirmId: 'cf-old',
        expiresAt: new Date(Date.now() - 1000).toISOString(),
      },
    })
    const expired = h.hub.pendingSnapshot({ id: 'u1', role: 'user' })
    expect(expired.ok && expired.snapshot.confirms.length === 0).toBe(true)
    // 客户端断开 → 快照清空（与 pendingAsks 同款）
    h.hub.handleClientMessage('c1', {
      type: 'confirm.request',
      request: { ...CONFIRM_REQUEST, confirmId: 'cf-2' },
    })
    h.hub.removeClient('c1', client.conn)
    h.hub.dropClientSessions('c1')
    const dropped = h.hub.pendingSnapshot({ id: 'u1', role: 'user' })
    expect(dropped.ok && dropped.snapshot.confirms.length === 0).toBe(true)
  })

  it('推送钩子：确认 / 提问 / 文件发属主 + 管理员；harmony 在线抑制；done 仅会话创建者', async () => {
    const h = await makePushHub()
    await seedClient(h, 'c1', 'u1')
    h.connectClient('c1')
    const owner = h.connectWeb({ id: 'u1', username: 'u1', role: 'user' })

    h.hub.handleClientMessage('c1', { type: 'confirm.request', request: CONFIRM_REQUEST })
    expect(h.pushed.at(-1)?.userIds).toEqual(['u1', 'u-admin'])
    expect(h.pushed.at(-1)?.notification.kind).toBe('confirm')
    expect(h.pushed.at(-1)?.notification.data['confirmId']).toBe('cf-1')
    // 载荷最小化：不带工具入参
    expect(JSON.stringify(h.pushed.at(-1)?.notification)).not.toContain('echo hi')

    h.hub.handleClientMessage('c1', { type: 'ask.request', request: ASK_REQUEST })
    expect(h.pushed.at(-1)?.notification.kind).toBe('ask')
    expect(h.pushed.at(-1)?.notification.data['requestId']).toBe('ask-1')

    h.hub.broadcastFileReceived(
      { fileId: 'f1', clientId: 'c1', name: '报告.docx', size: 10, at: new Date().toISOString() },
      'u1',
    )
    expect(h.pushed.at(-1)?.notification.kind).toBe('file')

    // done 事件：仅会话创建者收（u1 创建会话；管理员不收回执推送）。
    // 放在 harmony 在线抑制之前：手机上线后同一用户的推送会被正确抑制。
    h.hub.handleWebMessage(owner.conn, { type: 'session.create', requestId: 'sc', clientId: 'c1' })
    const created = owner.sent.at(-1) as { data: { sessionId: string } }
    h.pushed.length = 0
    h.hub.handleClientMessage('c1', {
      type: 'session.event',
      sessionId: created.data.sessionId,
      event: { type: 'done' } as never,
    })
    expect(h.pushed).toHaveLength(1)
    expect(h.pushed[0]?.userIds).toEqual(['u1'])
    expect(h.pushed[0]?.notification.kind).toBe('done')
    // 未记账会话的 done 不推
    h.hub.handleClientMessage('c1', {
      type: 'session.event',
      sessionId: 'center-unknown',
      event: { type: 'done' } as never,
    })
    expect(h.pushed).toHaveLength(1)

    // owner 的手机上线（web.hello）→ 确认推送只发管理员
    h.hub.handleWebMessage(owner.conn, { type: 'web.hello', client: 'harmony' })
    h.hub.handleClientMessage('c1', {
      type: 'confirm.request',
      request: { ...CONFIRM_REQUEST, confirmId: 'cf-3' },
    })
    expect(h.pushed.at(-1)?.userIds).toEqual(['u-admin'])
  })

  it('runRestCommand：复用既有管道（成功 / 离线 / 越权），临时连接不留痕', async () => {
    const h = await makePushHub()
    await seedClient(h, 'c1', 'u1')
    const client = h.connectClient('c1')
    // 假客户端：收到 confirm.resolve 命令即回 ok
    const originalSend = client.conn.send
    client.conn.send = (m) => {
      originalSend(m)
      const msg = m as { type: string; cmd?: { kind: string; requestId: string } }
      if (msg.type === 'cmd' && msg.cmd?.kind === 'confirm.resolve') {
        h.hub.handleClientMessage('c1', { type: 'result', requestId: msg.cmd.requestId, ok: true })
      }
    }
    const ok = await h.hub.runRestCommand(
      { id: 'u1', username: 'u1', role: 'user' },
      {
        type: 'confirm.resolve',
        requestId: 'rest-1',
        clientId: 'c1',
        confirmId: 'cf-1',
        approved: true,
      },
    )
    expect(ok).toMatchObject({ type: 'result', ok: true })

    const offline = await h.hub.runRestCommand(
      { id: 'u1', username: 'u1', role: 'user' },
      {
        type: 'confirm.resolve',
        requestId: 'rest-2',
        clientId: 'c-off',
        confirmId: 'x',
        approved: true,
      },
    )
    expect(offline).toMatchObject({ ok: false, error: 'E_CLIENT_NOT_FOUND' })

    const forbidden = await h.hub.runRestCommand(
      { id: 'u2', username: 'u2', role: 'user' },
      {
        type: 'confirm.resolve',
        requestId: 'rest-3',
        clientId: 'c1',
        confirmId: 'x',
        approved: true,
      },
    )
    expect(forbidden).toMatchObject({ ok: false, error: 'E_FORBIDDEN' })
  })
})
