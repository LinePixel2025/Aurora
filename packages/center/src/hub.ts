/**
 * 消息路由中心（docs/12 §4）：网页命令 → 客户端，客户端事件 → 属主 + 管理员。
 *
 * 信任边界：
 * - **属主关系只信服务器记账**：客户端属主来自客户端令牌（登记表持久化），
 *   会话属主记录在 `sessionOwners`（谁发起 `session.create` 谁拥有）——不信任任何一方自报；
 * - 命令转发前做**白名单预检**（`CENTER_REMOTE_CONFIG_PREFIXES`，仅 config.update；
 *   llm.switch 等专用命令不做预检，客户端侧还会再验一道）；
 * - 待回执的命令带超时，超时向网页端合成错误回执，不让请求悬死。
 */
import { randomBytes } from 'node:crypto'
import {
  CENTER_INPUT_ATTACHMENT_LIMIT,
  CENTER_INPUT_IMAGE_MAX_BYTES,
  CENTER_PENDING_SNAPSHOT_LIMIT,
  CENTER_PLUGIN_CALL_MAX_BYTES,
  CENTER_PLUGIN_CALL_PER_SECOND,
  CENTER_PLUGIN_EVENT_MAX_BYTES,
  CENTER_PLUGIN_PENDING_TIMEOUT_MS,
  CENTER_PLUGIN_SUBSCRIPTION_LIMIT,
  CENTER_REMOTE_CONFIG_PREFIXES,
  CENTER_SESSION_PREFIX,
  type AskSettleOutcome,
  type AskUserRequestPayload,
  type CenterClientMessage,
  type CenterCommand,
  type CenterPendingSnapshot,
  type CenterServerMessage,
  type CenterWebMessage,
  type CenterWebServerMessage,
  type ClientInfo,
  type ClientStatus,
  type ConfirmRequestPayload,
} from '@aurora/shared'
import type { UserRecord } from './auth.js'
import type { ClientRegistry } from './clients.js'
import type { Logger } from '@aurora/shared'
import type { PushNotification } from './push.js'

export interface ClientConn {
  clientId: string
  send(message: CenterServerMessage): void
  close(): void
}

export interface WebConn {
  id: string
  user: Pick<UserRecord, 'id' | 'username' | 'role'>
  send(message: CenterWebServerMessage): void
  /**
   * 连接标识（鸿蒙遥控台接入，docs/12 §15.4）：`web.hello` 首帧把手机连接标成
   * `'harmony'`；缺省 / 旧网页 = `'web'`。推送在线抑制只看 harmony 连接。
   */
  clientKind?: 'web' | 'harmony'
}

export interface HubDeps {
  clients: ClientRegistry
  usernameOf(userId: string): string
  serverVersion(): string
  logger?: Logger
  /**
   * 推送投递（docs/12 §15.3）：收方集合由 hub 按既有路由算好并做 harmony 在线抑制，
   * 偏好 / 限速 / 设备解析在 PushService 内。未注入 = 无推送（老装配器兼容）。
   */
  push?: { notify(userIds: string[], notification: PushNotification): void }
  /**
   * 某客户端的推送收方（属主 + 全部管理员，**含离线的**——WS 路由只发在线连接，
   * 推送恰恰要发给不在线的人）。未注入 = 无推送。
   */
  pushRecipients?: (clientId: string) => string[]
  /**
   * 查暂存文件（`file.send` 与 `session.input` 的附件校验共用，docs/12 §5）：
   * 服务器据此在转发前补齐 `name` / `size`，并校验附件归属与大小。
   * 返回 `undefined` = 文件不存在 / 已过期 → 命令回 `E_NOT_FOUND` 且不进 pending。
   * 未注入时两条命令一律 `E_NOT_FOUND`（老装配器兼容）。
   */
  fileLookup?: (fileId: string) => { clientId: string; name: string; size: number } | undefined
}

/** 待回执命令的超时：session.input 的回执是"客户端收下了"（毫秒级），15s 足够宽裕 */
const PENDING_TIMEOUT_MS = 15_000
/**
 * 语音中转命令（stt.transcribe / tts.synthesize，docs/12 §6.4）的待回执超时：
 * 客户端调本机 STT / TTS provider 本身就有 30s 级超时（stt.ts / tts.ts 的
 * `DEFAULT_TIMEOUT_MS`），沿用 15s 会让服务器**先于客户端**超时、把还在转写的
 * 请求报成 E_CLIENT_TIMEOUT。与协议注释「网页端回执等待放宽到 60s」对齐。
 */
const VOICE_PENDING_TIMEOUT_MS = 60_000
/** 语音中转命令（按 cmd.kind 判定，用放宽后的超时） */
const VOICE_KINDS: ReadonlySet<string> = new Set(['stt.transcribe', 'tts.synthesize'])

/**
 * 文件下发命令（`file.send`，docs/12 §5）的待回执超时：客户端要把文件**流式下载**
 * 到本机（可达 1 GB），15s 必然不够，10 分钟也会在慢网下误报 —— 沿用默认值会让服务器
 * **先于客户端**超时，把一次成功的下载报成 `E_CLIENT_TIMEOUT`（与 `VOICE_KINDS` 同一类坑）。
 */
const FILE_PENDING_TIMEOUT_MS = 30 * 60_000
/** 文件下发命令（按 cmd.kind 判定，用放宽后的超时） */
const FILE_KINDS: ReadonlySet<string> = new Set(['file.send'])

/**
 * 带图片附件的 `session.input` 的待回执超时（2026-10-18，docs/12 §5）：
 * 回执不再只是"收下了"——客户端要先按 `attachments` 逐张用自身令牌下载
 * （每张 ≤ 8 MiB，最多 5 张），弱网下可能远超 15s；沿用默认值会把一次成功的
 * 收下报成 `E_CLIENT_TIMEOUT`（与 `VOICE_KINDS` / `FILE_KINDS` 同一类坑）。
 */
const INPUT_ATTACHMENT_PENDING_TIMEOUT_MS = 5 * 60_000

/**
 * 待回执超时按命令分级（与 `VOICE_KINDS` / `FILE_KINDS` 同风格）：
 * 语音要等本机 provider（30s 级 → 60s）；文件下发要等整份文件落盘（→ 30 分钟）；
 * 带附件的 `session.input` 要等客户端下载多张图片（→ 5 分钟）；
 * 其余（会话数据 / 配置）毫秒级，15s 足够。
 */
function pendingTimeoutMs(cmd: CenterCommand): number {
  if (VOICE_KINDS.has(cmd.kind)) return VOICE_PENDING_TIMEOUT_MS
  if (FILE_KINDS.has(cmd.kind)) return FILE_PENDING_TIMEOUT_MS
  // 插件侧 RPC 自身 10s 超时，中转留出余量（docs/12 §6.5）
  if (cmd.kind === 'plugin.panelData') return CENTER_PLUGIN_PENDING_TIMEOUT_MS
  // 附件是同一 kind 的载荷差异，只能看 cmd 本身（其余 kind 用集合判定即可）
  if (cmd.kind === 'session.input' && (cmd.attachments?.length ?? 0) > 0) {
    return INPUT_ATTACHMENT_PENDING_TIMEOUT_MS
  }
  return PENDING_TIMEOUT_MS
}

/**
 * 待回执条目（P1-03），键为 `${webConnId}:${requestId}`。
 *
 * 键里带网页连接 id：两条页签用相同 requestId 发命令时各记各的，不再互相覆盖
 * （旧实现是全局 `requestId` 单键）。
 * `clientId` 记的是**这条命令被转发给的那台客户端**：回执必须由它发回，别台客户端
 * 拿猜到的 requestId 伪造 result 会被 `settlePending` 直接丢掉。
 */
interface PendingEntry {
  webConnId: string
  clientId: string
  requestId: string
  timer: NodeJS.Timeout
  /** 回执结算（成功 / 失败 / 超时）后的可选回调（远程续跑用来清进行中标记 / 缓存回执） */
  onSettled?: (ok: boolean, data?: unknown, error?: string) => void
}

/** 纯对象判定（数组 / null / 标量一律不算）：入站消息的形状守卫共用（P0-01 / P1-02） */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 结算原因归化：未知取值按 `'answered'`（客户端已结算，网页端只需要知道"可以收起了"） */
function normalizeSettleOutcome(value: unknown): AskSettleOutcome {
  return value === 'skipped' || value === 'timedOut' || value === 'aborted' ? value : 'answered'
}

/**
 * 入站的字符串数组（`ask.settled` 的作答）：**整体要么是合法数组要么 undefined**。
 *
 * 畸形的入站帧（`answers: 'x'`、`answers: {}`、元素含非字符串）不让它半截通过：
 * 只读卡宁可只显示结算原因，也不要显示一个来路不明的"答案"。
 */
function stringArrayOf(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.every((item) => typeof item === 'string') ? [...(value as string[])] : undefined
}

/** 二维字符串数组（多问时的分组作答）：逐层校验，任一层不合法即整体丢弃 */
function stringMatrixOf(value: unknown): string[][] | undefined {
  if (!Array.isArray(value)) return undefined
  const groups: string[][] = []
  for (const group of value) {
    const parsed = stringArrayOf(group)
    if (parsed === undefined) return undefined
    groups.push(parsed)
  }
  return groups
}

/**
 * `session.input` 的附件 id 列表（2026-10-18，docs/12 §5）：去重并保持发送顺序。
 *
 * 畸形入站帧（`attachments: 'x'` / `{}` / 元素非字符串）整体拒绝为 `undefined`
 * ——不静默吞掉一半附件（否则网页端以为图发出去了，模型却只看到文字）。
 * 缺省（undefined）按"没有附件"处理，返回空数组。
 */
function attachmentIdsOf(value: unknown): string[] | undefined {
  if (value === undefined) return []
  if (!Array.isArray(value)) return undefined
  if (!value.every((item) => typeof item === 'string')) return undefined
  return [...new Set(value as string[])]
}

const pendingKey = (webConnId: string, requestId: string): string => `${webConnId}:${requestId}`

/** 插件面板订阅键：clientId 也进键，多设备同名面板互不串（docs/12 §6.5） */
const pluginSubKey = (clientId: string, pluginId: string, panelId: string): string =>
  `${clientId}\u0000${pluginId}\u0000${panelId}`

/** 插件面板命令的 method / event 名长度上限（与桌面面板 RPC 同口径） */
const PLUGIN_NAME_MAX = 64

/**
 * JSON 序列化后的字节数；循环引用等不可序列化值返回 `undefined`（调用方按非法处理）。
 * 插件面板的 params / values / payload 都按**序列化后**的字节数限流。
 */
function jsonByteLength(value: unknown): number | undefined {
  try {
    const text = JSON.stringify(value)
    return typeof text === 'string' ? Buffer.byteLength(text, 'utf8') : undefined
  } catch {
    return undefined
  }
}

/** 会话类命令（带 sessionId）：forwardCommand 时未记账则顺带补记属主（与 create 同款） */
const SESSION_OWNER_KINDS: ReadonlySet<string> = new Set([
  'session.input',
  'session.activate',
  'session.visibility',
  'session.setPermission',
  'session.setProject',
  'session.setModel',
])

export class Hub {
  private readonly clientConns = new Map<string, ClientConn>()
  private readonly webConns = new Map<string, WebConn>()
  /** `${webConnId}:${requestId}` → 待回执条目（回执路由 + 超时；键含连接 id，见 PendingEntry） */
  private readonly pending = new Map<string, PendingEntry>()
  /** sessionId → { userId, clientId }（会话属主记账） */
  private readonly sessionOwners = new Map<string, { userId: string; clientId: string }>()
  /** clientId → 最近一次状态快照（网页端展示开关 / 模式） */
  private readonly statusByClient = new Map<string, ClientStatus>()
  /**
   * requestId → 未过期的提问（`ask.request` 登记，v0.3.3 docs/12 §5）。
   *
   * 只存内存、不持久化（与「服务器不缓存会话内容」同口径，这里缓存的是一条尚未结算的
   * 待答问题）；`ask.resolve` 或过期后被清除。网页端新连上时回放，否则刷新一次页签就
   * 再也答不上（提问窗口 180s，比确认卡的 60s 长得多）。
   */
  private readonly pendingAsks = new Map<
    string,
    { clientId: string; sessionId: string; request: AskUserRequestPayload }
  >()
  /**
   * confirmId → 未过期的确认卡（鸿蒙遥控台接入，docs/12 §15.4）。
   *
   * 与 pendingAsks 同款只存内存，但**不向网页端回放**（确认卡 60s 窗口短，
   * 「网页刷新不回放」是既有行为，保持不变）——只供 `GET /api/pending` 给 App
   * 冷启动对账：推送唤醒时进程是冷的，WS 回放之外还需要一次 REST 拉齐。
   * 客户端本地结算不上行（确认卡无 settled 通道），按 expiresAt 自然过期清扫。
   */
  private readonly pendingConfirms = new Map<
    string,
    { clientId: string; sessionId: string; request: ConfirmRequestPayload; expiresAtMs: number }
  >()
  /**
   * 插件面板订阅（docs/12 §6.5）：网页连接 → 订阅键集合；订阅键 → 引用计数 + 目标。
   * 引用计数跨页签共享 —— 只在第一个页签订阅时向客户端下发 `plugin.subscribe`，
   * 最后一个退订 / 断线时才下发 `plugin.unsubscribe`。
   */
  private readonly webPluginSubs = new Map<string, Set<string>>()
  private readonly pluginRefs = new Map<
    string,
    { clientId: string; pluginId: string; panelId: string; count: number }
  >()
  /** 插件面板调用限速：网页连接 → 最近 1 秒内的调用时间戳 */
  private readonly pluginCallLog = new Map<string, number[]>()
  /**
   * 远程续跑的回执缓存（阶段 03 T03.6，docs/12 §6.6）：键 = `${clientId}\0${requestId}\0${sessionId}\0${jobId}`。
   * 同一条网页连接、同一 `requestId` 的重发（断线重连 / 重试）命中缓存时直接回放成功回执
   * （`data` 带 `replayed: true`），**不再次下发命令**，也就不会创建第二次执行；失败回执不缓存。
   */
  private readonly resumeReceipts = new Map<
    string,
    { data: Record<string, unknown>; expiresAt: number }
  >()
  /** 远程续跑进行中的请求（同一键的重发在首次完成前不再下发第二条命令） */
  private readonly resumeInFlight = new Map<string, true>()

  constructor(private readonly deps: HubDeps) {}

  // ─────────────── 连接生命周期 ───────────────

  registerClient(conn: ClientConn, status: ClientStatus): void {
    this.clientConns.set(conn.clientId, conn)
    // hello 派生的占位快照不含 `voice`（只带 capabilities，见 server.ts 的 helloToStatus），
    // 而无条件覆盖会把上一轮带 voice 的完整快照换成「没有语音」——恰好此刻新连上的网页
    // 页签就会读到一个没有麦克风 / 朗读按钮的界面。新连接的第一条真 `status` 毫秒级到达即
    // 刷新，这里只需保住旧值。首次连接（或服务器重启后）没有旧值，行为不变。
    const previous = this.statusByClient.get(conn.clientId)
    const merged: ClientStatus = { ...status }
    // 同 voice：hello 派生的占位快照不带插件目录，别把上一轮完整目录覆盖没了
    if (previous?.voice !== undefined && status.voice === undefined) merged.voice = previous.voice
    if (previous?.plugins !== undefined && status.plugins === undefined) {
      merged.plugins = previous.plugins
    }
    this.statusByClient.set(conn.clientId, merged)
    conn.send({
      type: 'welcome',
      serverVersion: this.deps.serverVersion(),
      clientId: conn.clientId,
    })
    // 重连补订阅（docs/12 §6.5）：网页端订阅还在，客户端侧的订阅表随断线清空
    for (const entry of this.pluginRefs.values()) {
      if (entry.clientId !== conn.clientId || entry.count <= 0) continue
      conn.send({ type: 'cmd', cmd: this.pluginSubscriptionCommand('subscribe', entry) })
    }
    this.broadcastClients()
  }

  /**
   * 断开某个客户端。`conn` 传了就做**身份校验**：只有 `clientConns` 里当前那条
   * 就是这条连接时才删。
   *
   * 为什么需要校验：重连场景下同一 clientId 的新连接可能已经注册完成，旧 socket 的
   * `close` 才迟到（心跳 terminate 与新建连交错、或客户端改配置后立即重连）。
   * 无条件 `delete` 会把**刚上线的新连接**删掉 → 网页端显示离线、且要等下一次重连才恢复
   * （用户感知就是「上线状态不对 / 慢半拍」）。管理员「解除登记」等按 clientId 主动踢人的
   * 路径不传 `conn`，语义是"不管当前是哪条都踢掉"。
   */
  removeClient(clientId: string, conn?: ClientConn): boolean {
    const current = this.clientConns.get(clientId)
    if (current === undefined) return false
    if (conn !== undefined && current !== conn) return false
    this.clientConns.delete(clientId)
    this.broadcastClients()
    return true
  }

  registerWeb(conn: WebConn): void {
    this.webConns.set(conn.id, conn)
    conn.send({ type: 'clients', clients: this.buildClientInfos(conn.user) })
    this.sendStatusTo(conn)
    this.sendPendingAsksTo(conn)
  }

  removeWeb(connId: string): void {
    this.webConns.delete(connId)
    this.pluginCallLog.delete(connId)
    const subs = this.webPluginSubs.get(connId)
    this.webPluginSubs.delete(connId)
    if (subs === undefined) return
    // 网页断线 = 这一连接的全部订阅退订；归零的才通知客户端停推
    for (const key of subs) this.releasePluginSub(key)
  }

  isOnline(clientId: string): boolean {
    return this.clientConns.has(clientId)
  }

  getStatus(clientId: string): ClientStatus | undefined {
    return this.statusByClient.get(clientId)
  }

  // ─────────────── 网页 → 客户端 ───────────────

  handleWebMessage(conn: WebConn, message: CenterWebMessage): void {
    switch (message.type) {
      case 'web.hello':
        // 连接标识（docs/12 §15.4）：只允许把连接标成 harmony（手机 App 首帧）；
        // 畸形 / 未知取值忽略，缺省仍是 web。无回执（标识类消息，不是命令）。
        if (message.client === 'harmony') conn.clientKind = 'harmony'
        break
      case 'session.create':
        this.handleSessionCreate(conn, message.clientId, message.requestId)
        break
      case 'session.input':
        this.forwardSessionInput(conn, message)
        break
      case 'session.abort':
        this.forwardCommand(conn, message.clientId, {
          kind: 'session.abort',
          requestId: message.requestId,
          sessionId: message.sessionId,
          agentRequestId: message.agentRequestId,
        })
        break
      case 'config.get':
        this.forwardCommand(conn, message.clientId, {
          kind: 'config.get',
          requestId: message.requestId,
        })
        break
      case 'config.update':
        this.forwardCommand(
          conn,
          message.clientId,
          {
            kind: 'config.update',
            requestId: message.requestId,
            patch: message.patch,
          },
          this.checkPatch(message.patch),
        )
        break
      case 'mode.switch':
        this.forwardCommand(conn, message.clientId, {
          kind: 'mode.switch',
          requestId: message.requestId,
          mode: message.mode,
        })
        break
      case 'confirm.resolve':
        // 确认卡批复：授权与离线判定同其他命令；客户端的 result 回执走通用 pending
        // 通道转回网页端（网页端 requestId 保持不变）。
        // 批复即从待办快照摘除（docs/12 §15.4；客户端本地结算不上行，靠过期清扫兜底）。
        this.pendingConfirms.delete(message.confirmId)
        this.forwardCommand(conn, message.clientId, {
          kind: 'confirm.resolve',
          requestId: message.requestId,
          confirmId: message.confirmId,
          approved: message.approved,
        })
        break
      case 'ask.resolve': {
        // 提问卡作答（v0.3.3）：先把它从待答表里摘掉（同一 requestId 的第二条页签再作答时
        // 客户端会因已结算回 `settled: false`），再走与 confirm.resolve 同一条转发管道。
        // 逐问作答过 stringMatrixOf：畸形入站帧整体清洗为 undefined，不让来路不明的答案下发。
        this.pendingAsks.delete(message.requestId)
        const answersByQuestion = stringMatrixOf(message.answersByQuestion)
        this.forwardCommand(conn, message.clientId, {
          kind: 'ask.resolve',
          requestId: message.requestId,
          sessionId: message.sessionId,
          answers: message.answers,
          ...(answersByQuestion === undefined ? {} : { answersByQuestion }),
          ...(message.skipped === true ? { skipped: true } : {}),
        })
        break
      }
      // ── 远程会话管理（docs/12 §6.3）：授权与回执同其他命令 ──
      case 'session.list':
        this.forwardCommand(conn, message.clientId, {
          kind: 'session.list',
          requestId: message.requestId,
        })
        break
      case 'session.activate':
        this.forwardCommand(conn, message.clientId, {
          kind: 'session.activate',
          requestId: message.requestId,
          sessionId: message.sessionId,
        })
        break
      case 'session.visibility':
        this.forwardCommand(conn, message.clientId, {
          kind: 'session.visibility',
          requestId: message.requestId,
          sessionId: message.sessionId,
          visible: message.visible,
        })
        break
      case 'session.setPermission':
        this.forwardCommand(conn, message.clientId, {
          kind: 'session.setPermission',
          requestId: message.requestId,
          sessionId: message.sessionId,
          permissionMode: message.permissionMode,
        })
        break
      case 'session.setProject':
        this.forwardCommand(conn, message.clientId, {
          kind: 'session.setProject',
          requestId: message.requestId,
          sessionId: message.sessionId,
          projectId: message.projectId,
        })
        break
      case 'session.setModel':
        // 会话级模型覆盖（本轮，docs/06 §3）：会话数据操作（毫秒级），沿用默认待回执超时。
        // `model` 为空串 = 清除覆盖 —— 原样透传，是否合法由客户端裁决。
        this.forwardCommand(conn, message.clientId, {
          kind: 'session.setModel',
          requestId: message.requestId,
          sessionId: message.sessionId,
          ...(message.providerId === undefined ? {} : { providerId: message.providerId }),
          model: message.model,
        })
        break
      case 'session.resumeJob':
        this.forwardResumeJob(conn, message)
        break
      case 'file.prepare':
        if (
          typeof message.name !== 'string' ||
          message.name.length === 0 ||
          message.name.length > 255 ||
          !Number.isSafeInteger(message.size) ||
          message.size < 0 ||
          typeof message.origin !== 'string' ||
          message.origin.length > 2048
        ) {
          conn.send({
            type: 'result',
            requestId: message.requestId,
            ok: false,
            error: 'E_BAD_REQUEST',
          })
          break
        }
        this.forwardCommand(conn, message.clientId, {
          kind: 'file.prepare',
          requestId: message.requestId,
          name: message.name,
          size: message.size,
          origin: message.origin,
        })
        break
      case 'file.send':
        // 把暂存文件推给该客户端落盘（本轮，docs/12 §5）：**服务器查索引补齐 name/size**
        // 后再下发（客户端不必自己 HEAD），查不到直接回 E_NOT_FOUND 不进 pending。
        this.forwardFileSend(conn, message.clientId, message.requestId, message.fileId)
        break
      case 'project.list':
        this.forwardCommand(conn, message.clientId, {
          kind: 'project.list',
          requestId: message.requestId,
        })
        break
      case 'project.add':
        if (this.statusByClient.get(message.clientId)?.center.projectManagement !== true) {
          conn.send({
            type: 'result',
            requestId: message.requestId,
            ok: false,
            error: 'E_UNSUPPORTED',
          })
          break
        }
        if (
          typeof message.root !== 'string' ||
          message.root.trim() === '' ||
          message.root.length > 2048
        ) {
          conn.send({
            type: 'result',
            requestId: message.requestId,
            ok: false,
            error: 'E_INVALID_ARGUMENT',
          })
          break
        }
        this.forwardCommand(conn, message.clientId, {
          kind: 'project.add',
          requestId: message.requestId,
          root: message.root,
          ...(message.name === undefined ? {} : { name: message.name.slice(0, 120) }),
          ...(message.createDirectory === true ? { createDirectory: true } : {}),
        })
        break
      case 'project.browse':
        if (this.statusByClient.get(message.clientId)?.center.projectManagement !== true) {
          conn.send({
            type: 'result',
            requestId: message.requestId,
            ok: false,
            error: 'E_UNSUPPORTED',
          })
          break
        }
        if (
          message.path !== undefined &&
          (typeof message.path !== 'string' || message.path.length > 2048)
        ) {
          conn.send({
            type: 'result',
            requestId: message.requestId,
            ok: false,
            error: 'E_INVALID_ARGUMENT',
          })
          break
        }
        this.forwardCommand(conn, message.clientId, {
          kind: 'project.browse',
          requestId: message.requestId,
          ...(message.path === undefined ? {} : { path: message.path }),
        })
        break
      case 'project.mkdir':
        if (this.statusByClient.get(message.clientId)?.center.projectManagement !== true) {
          conn.send({
            type: 'result',
            requestId: message.requestId,
            ok: false,
            error: 'E_UNSUPPORTED',
          })
          break
        }
        if (
          typeof message.parent !== 'string' ||
          message.parent.trim() === '' ||
          message.parent.length > 2048 ||
          typeof message.name !== 'string' ||
          message.name.trim() === '' ||
          message.name.length > 120
        ) {
          conn.send({
            type: 'result',
            requestId: message.requestId,
            ok: false,
            error: 'E_INVALID_ARGUMENT',
          })
          break
        }
        this.forwardCommand(conn, message.clientId, {
          kind: 'project.mkdir',
          requestId: message.requestId,
          parent: message.parent,
          name: message.name,
        })
        break
      case 'session.history':
        // 历史回放（docs/12 §5 第 7 步 / §6.3）：普通命令转发，授权 / 离线 / 超时判定
        // 同其他命令；客户端从 SessionStore 读盘回传，`result.data` 携带历史消息数组。
        // 服务器不缓存、不记账 —— 历史只在回执里路过。
        this.forwardCommand(conn, message.clientId, {
          kind: 'session.history',
          requestId: message.requestId,
          sessionId: message.sessionId,
        })
        break
      case 'session.readImage':
        // 对话图片读取：与历史回放同一条“客户端现场读、服务器只转发”的零存储路径。
        this.forwardCommand(conn, message.clientId, {
          kind: 'session.readImage',
          requestId: message.requestId,
          sessionId: message.sessionId,
          imageId: message.imageId,
        })
        break
      case 'llm.switch':
        // 专用命令，不做 config.update 的白名单预检（checkPatch 只服务 config.update）
        this.forwardCommand(conn, message.clientId, {
          kind: 'llm.switch',
          requestId: message.requestId,
          ...(message.providerId === undefined ? {} : { providerId: message.providerId }),
          ...(message.model === undefined ? {} : { model: message.model }),
          ...(message.reasoningEffort === undefined
            ? {}
            : { reasoningEffort: message.reasoningEffort }),
        })
        break
      // ── 远程自动化管理（docs/13 §10）：客户端存数据、服务器只转发不缓存。
      // 授权 / 离线 / 超时判定同其他命令；无 sessionId，不进会话属主记账
      //（session.list / project.list 同款处理）。
      case 'automation.list':
        this.forwardCommand(conn, message.clientId, {
          kind: 'automation.list',
          requestId: message.requestId,
        })
        break
      case 'automation.catalog':
        this.forwardCommand(conn, message.clientId, {
          kind: 'automation.catalog',
          requestId: message.requestId,
        })
        break
      case 'automation.save':
        this.forwardCommand(conn, message.clientId, {
          kind: 'automation.save',
          requestId: message.requestId,
          definition: message.definition,
        })
        break
      case 'automation.delete':
        this.forwardCommand(conn, message.clientId, {
          kind: 'automation.delete',
          requestId: message.requestId,
          id: message.id,
        })
        break
      case 'automation.run':
        this.forwardCommand(conn, message.clientId, {
          kind: 'automation.run',
          requestId: message.requestId,
          id: message.id,
        })
        break
      case 'automation.history':
        this.forwardCommand(conn, message.clientId, {
          kind: 'automation.history',
          requestId: message.requestId,
          ...(message.automationId === undefined ? {} : { automationId: message.automationId }),
          ...(message.mode === undefined ? {} : { mode: message.mode }),
          ...(message.limit === undefined ? {} : { limit: message.limit }),
          ...(message.offset === undefined ? {} : { offset: message.offset }),
        })
        break
      // ── 语音中转（v0.3.2，docs/12 §6.4）：客户端用本机已配 STT / TTS provider，
      // 服务器只转发不缓存（音频不落盘、不进任何存储）。授权 / 离线判定同其他命令；
      // 无 sessionId，不进会话属主记账（automation.* 同款）。回执等待放宽到 60s，
      // 见 VOICE_PENDING_TIMEOUT_MS。
      case 'stt.transcribe':
        this.forwardCommand(conn, message.clientId, {
          kind: 'stt.transcribe',
          requestId: message.requestId,
          audioBase64: message.audioBase64,
          mime: message.mime,
        })
        break
      case 'tts.synthesize':
        this.forwardCommand(conn, message.clientId, {
          kind: 'tts.synthesize',
          requestId: message.requestId,
          text: message.text,
        })
        break
      // ── 插件侧栏面板中继（docs/12 §6.5）：授权**只认设备属主**（管理员不跨用户），
      // 因为插件面板内容属于个人数据。转发 / 订阅 / 事件三条链都按同一条口径。
      case 'plugin.panelData':
        this.forwardPluginCall(conn, message)
        break
      case 'plugin.subscribe':
        this.subscribePlugin(conn, message, true)
        break
      case 'plugin.unsubscribe':
        this.subscribePlugin(conn, message, false)
        break
      default:
        break // 协议只增不改：未知类型忽略
    }
  }

  /**
   * 受限远程续跑（阶段 03 T03.6，docs/12 §6.6）：操作者 / 设备 / 会话绑定校验 → 能力位
   * 与空值守卫 → 重发缓存 / 进行中拦截 → 交给 `forwardCommand`（授权 / 在线 / 回执 / 超时）。
   *
   * 绑定口径：设备必须是当前网页用户名下（管理员例外，同 `authorize`），会话属主记账
   * （`sessionOwners`）必须命中当前用户或回落到该设备登记表的属主，且记账的 `clientId`
   * 必须就是目标设备 —— 防止拿别人的 jobId 跨设备 / 跨会话续跑。客户端侧的任务归属校验
   * 仍是最后一道（`job.sessionId !== sessionId` 拒绝）。
   */
  private forwardResumeJob(
    conn: WebConn,
    message: Extract<CenterWebMessage, { type: 'session.resumeJob' }>,
  ): void {
    const { clientId, requestId, sessionId, jobId } = message
    if (
      typeof requestId !== 'string' ||
      requestId === '' ||
      typeof clientId !== 'string' ||
      clientId === '' ||
      typeof sessionId !== 'string' ||
      sessionId === '' ||
      !sessionId.startsWith(CENTER_SESSION_PREFIX) ||
      typeof jobId !== 'string' ||
      jobId === '' ||
      jobId.length > 128
    ) {
      conn.send({ type: 'result', requestId, ok: false, error: 'E_INVALID_ARGUMENT' })
      return
    }
    const denial = this.authorize(conn, clientId)
    if (denial !== undefined) {
      conn.send({ type: 'result', requestId, ok: false, error: denial })
      return
    }
    const record = this.deps.clients.get(clientId)
    const owner = this.sessionOwners.get(sessionId)
    if (owner !== undefined) {
      if (owner.clientId !== clientId) {
        conn.send({ type: 'result', requestId, ok: false, error: 'E_FORBIDDEN' })
        return
      }
      if (conn.user.role !== 'admin' && owner.userId !== conn.user.id) {
        conn.send({ type: 'result', requestId, ok: false, error: 'E_FORBIDDEN' })
        return
      }
    } else if (
      record !== undefined &&
      conn.user.role !== 'admin' &&
      record.ownerUserId !== conn.user.id
    ) {
      // 未记账的历史会话：回落到设备登记属主，非属主不能借命中的 sessionId 续跑
      conn.send({ type: 'result', requestId, ok: false, error: 'E_FORBIDDEN' })
      return
    }
    const status = this.statusByClient.get(clientId)
    if (status?.center.allowRemoteSession === false) {
      conn.send({ type: 'result', requestId, ok: false, error: 'E_REMOTE_DISABLED' })
      return
    }
    if (status?.center.resumeJob !== true) {
      // 旧客户端未声明能力：不转发，提示网页端（回桌面操作）
      conn.send({ type: 'result', requestId, ok: false, error: 'E_UNSUPPORTED' })
      return
    }
    // 键不含 webConnId：网页刷新 / WS 重连后同一 requestId 的重发也应回放原回执，
    // 而不是让客户端再执行一次（授权与属主绑定在上方已经校验；客户端侧另有同键回执缓存兜底）。
    const key = `${clientId}\u0000${requestId}\u0000${sessionId}\u0000${jobId}`
    const now = Date.now()
    for (const [cachedKey, entry] of this.resumeReceipts) {
      if (entry.expiresAt <= now) this.resumeReceipts.delete(cachedKey)
    }
    const cached = this.resumeReceipts.get(key)
    if (cached !== undefined) {
      conn.send({
        type: 'result',
        requestId,
        ok: true,
        data: { ...cached.data, replayed: true },
      })
      return
    }
    if (this.resumeInFlight.has(key)) {
      conn.send({ type: 'result', requestId, ok: false, error: 'E_BUSY' })
      return
    }
    this.resumeInFlight.set(key, true)
    this.forwardCommand(
      conn,
      clientId,
      { kind: 'session.resumeJob', requestId, sessionId, jobId },
      undefined,
      (ok, data, error) => {
        this.resumeInFlight.delete(key)
        if (ok && typeof data === 'object' && data !== null) {
          const record = data as Record<string, unknown>
          if (typeof record['agentRequestId'] === 'string' && record['agentRequestId'] !== '') {
            this.rememberResumeReceipt(key, record)
          }
        }
        if (error === 'E_CLIENT_TIMEOUT') {
          // 超时由 forwardCommand 的定时器统一合成；这里只清进行中标记（不缓存失败）
        }
      },
    )
  }

  /** 缓存成功的续跑回执（有界 + TTL 10 分钟；只存关联字段，不存任务正文） */
  private rememberResumeReceipt(key: string, data: Record<string, unknown>): void {
    const now = Date.now()
    const entry = {
      data: {
        agentRequestId: data['agentRequestId'],
        sessionId: data['sessionId'],
        jobId: data['jobId'],
      },
      expiresAt: now + 10 * 60_000,
    }
    for (const [cachedKey, cached] of this.resumeReceipts) {
      if (cached.expiresAt <= now) this.resumeReceipts.delete(cachedKey)
    }
    while (this.resumeReceipts.size >= 200) {
      const oldest = this.resumeReceipts.keys().next()
      if (oldest.done === true) break
      this.resumeReceipts.delete(oldest.value)
    }
    this.resumeReceipts.set(key, entry)
  }

  private handleSessionCreate(conn: WebConn, clientId: string, requestId: string): void {
    const denial = this.authorize(conn, clientId)
    if (denial !== undefined) {
      conn.send({ type: 'result', requestId, ok: false, error: denial })
      return
    }
    const sessionId = `${CENTER_SESSION_PREFIX}${randomBytes(5).toString('hex')}`
    this.sessionOwners.set(sessionId, { userId: conn.user.id, clientId })
    this.deps.logger?.info('远程会话已创建', { sessionId, clientId, userId: conn.user.id })
    conn.send({ type: 'result', requestId, ok: true, data: { sessionId } })
  }

  /**
   * 文件下发（`file.send`，本轮 docs/12 §5）：授权 → 查索引补齐 name/size → 交给 `forwardCommand`。
   *
   * 校验比普通命令多一条：**文件的来源客户端也必须是这个用户的**（或他是管理员），
   * 否则任何登录用户都能把自己名下的文件推给别人的设备（跨租户写入对方磁盘）。
   * 网页自己上传的文件来源就是目标客户端，天然通过。
   */
  private forwardFileSend(
    conn: WebConn,
    clientId: string,
    requestId: string,
    fileId: string,
  ): void {
    const denial = this.authorize(conn, clientId)
    if (denial !== undefined) {
      conn.send({ type: 'result', requestId, ok: false, error: denial })
      return
    }
    const record = this.deps.fileLookup?.(fileId)
    if (record === undefined) {
      conn.send({ type: 'result', requestId, ok: false, error: 'E_NOT_FOUND' })
      return
    }
    if (conn.user.role !== 'admin') {
      const source = this.deps.clients.get(record.clientId)
      if (source === undefined || source.ownerUserId !== conn.user.id) {
        conn.send({ type: 'result', requestId, ok: false, error: 'E_FORBIDDEN' })
        return
      }
    }
    this.forwardCommand(conn, clientId, {
      kind: 'file.send',
      requestId,
      fileId,
      name: record.name,
      size: record.size,
    })
  }

  /**
   * 远程消息（`session.input`，2026-10-18 起可带图片附件，docs/12 §5）：
   * 授权 → 附件形状 / 数量 → 逐个查索引（存在、归属目标客户端、大小）→
   * 目标客户端能力位 → 补齐 `name` 后交给 `forwardCommand`。
   *
   * 为什么服务器要逐个校验而不是转发后让客户端失败：客户端拿到一个已过期 / 别人的
   * fileId 只会得到一次无谓的下载失败，模型那边却已经把"带图的消息"当成功了；
   * 网页端也拿不到可读的失败原因。这里任一附件不合法就**整条拒绝**（不进 pending），
   * 与 `file.send` 的 `E_NOT_FOUND` 同一口径。
   */
  private forwardSessionInput(
    conn: WebConn,
    message: Extract<CenterWebMessage, { type: 'session.input' }>,
  ): void {
    const { clientId, requestId } = message
    const denial = this.authorize(conn, clientId)
    if (denial !== undefined) {
      conn.send({ type: 'result', requestId, ok: false, error: denial })
      return
    }
    const fileIds = attachmentIdsOf(message.attachments)
    if (fileIds === undefined) {
      conn.send({ type: 'result', requestId, ok: false, error: 'E_INVALID_ARGUMENT' })
      return
    }
    // 先去重再计数：同一张图被网页端重复选中不算"超数量"
    if (fileIds.length > CENTER_INPUT_ATTACHMENT_LIMIT) {
      conn.send({ type: 'result', requestId, ok: false, error: 'E_INVALID_ARGUMENT' })
      return
    }
    const attachments: Array<{ fileId: string; name: string }> = []
    for (const fileId of fileIds) {
      const record = this.deps.fileLookup?.(fileId)
      if (record === undefined) {
        conn.send({ type: 'result', requestId, ok: false, error: 'E_NOT_FOUND' })
        return
      }
      // 附件必须就是**为这台客户端**上传的（网页 `POST /api/uploads?clientId=` 的归属），
      // 否则任何登录用户都能把任意暂存文件塞进别人设备的模型输入里（跨租户读）。
      if (record.clientId !== clientId) {
        conn.send({ type: 'result', requestId, ok: false, error: 'E_FORBIDDEN' })
        return
      }
      if (record.size > CENTER_INPUT_IMAGE_MAX_BYTES) {
        conn.send({ type: 'result', requestId, ok: false, error: 'E_INVALID_ARGUMENT' })
        return
      }
      attachments.push({ fileId, name: record.name })
    }
    // 旧客户端（hello 未上报 `inputAttachments` 能力位）收到附件只会静默丢掉图片；
    // 网页端按同一能力位不提供粘贴，这里再拒一道（缺省 = 不支持）。
    if (attachments.length > 0) {
      const target = this.statusByClient.get(clientId)
      if (target?.center.inputAttachments !== true) {
        conn.send({ type: 'result', requestId, ok: false, error: 'E_UNSUPPORTED' })
        return
      }
    }
    this.forwardCommand(conn, clientId, {
      kind: 'session.input',
      requestId,
      sessionId: message.sessionId,
      text: message.text,
      ...(attachments.length === 0 ? {} : { attachments }),
    })
  }

  /**
   * 插件面板调用（docs/12 §6.5）：授权（仅属主）→ 在线 → 目录命中 → 载荷上限 →
   * 限速 → 转发。目录来自客户端最近一次 `ClientStatus.plugins`，不在目录里的面板
   * 一律不下发（旧客户端 / 已卸载 / 闸门关闭都是这条）。
   */
  private forwardPluginCall(
    conn: WebConn,
    message: Extract<CenterWebMessage, { type: 'plugin.panelData' }>,
  ): void {
    const { requestId, clientId } = message
    const ids = this.pluginIdsOf(message)
    if (ids === undefined) {
      conn.send({ type: 'result', requestId, ok: false, error: 'E_INVALID_ARGUMENT' })
      return
    }
    const denial = this.authorizeOwner(conn, clientId) ?? this.pluginPanelError(clientId, ids)
    if (denial !== undefined) {
      conn.send({ type: 'result', requestId, ok: false, error: denial })
      return
    }
    const method = message.method ?? 'refresh'
    if (
      typeof method !== 'string' ||
      method === '' ||
      method.length > PLUGIN_NAME_MAX ||
      (message.params !== undefined && !isRecord(message.params)) ||
      (message.values !== undefined && !isRecord(message.values))
    ) {
      conn.send({ type: 'result', requestId, ok: false, error: 'E_INVALID_ARGUMENT' })
      return
    }
    const payloadBytes = jsonByteLength({ params: message.params, values: message.values })
    if (payloadBytes === undefined || payloadBytes > CENTER_PLUGIN_CALL_MAX_BYTES) {
      conn.send({ type: 'result', requestId, ok: false, error: 'E_INVALID_ARGUMENT' })
      return
    }
    if (!this.allowPluginCall(conn.id)) {
      conn.send({ type: 'result', requestId, ok: false, error: 'E_RATE_LIMITED' })
      return
    }
    this.forwardCommand(conn, clientId, {
      kind: 'plugin.panelData',
      requestId,
      pluginId: ids.pluginId,
      panelId: ids.panelId,
      method,
      ...(message.params === undefined ? {} : { params: message.params }),
      ...(message.values === undefined ? {} : { values: message.values }),
    })
  }

  /**
   * 订阅 / 退订（docs/12 §6.5）：服务器本地立即回执；按网页连接 + 引用计数决定是否
   * 向客户端下发。重复订阅幂等，退订未订阅项也幂等（网页重连后重复调用是常态）。
   */
  private subscribePlugin(
    conn: WebConn,
    message: Extract<CenterWebMessage, { type: 'plugin.subscribe' | 'plugin.unsubscribe' }>,
    subscribe: boolean,
  ): void {
    const { requestId, clientId } = message
    const ids = this.pluginIdsOf(message)
    if (ids === undefined) {
      conn.send({ type: 'result', requestId, ok: false, error: 'E_INVALID_ARGUMENT' })
      return
    }
    const denial = this.authorizeOwner(conn, clientId) ?? this.pluginPanelError(clientId, ids)
    if (denial !== undefined) {
      conn.send({ type: 'result', requestId, ok: false, error: denial })
      return
    }
    const key = pluginSubKey(clientId, ids.pluginId, ids.panelId)
    const subs = this.webPluginSubs.get(conn.id) ?? new Set<string>()
    if (subscribe) {
      if (!subs.has(key)) {
        if (subs.size >= CENTER_PLUGIN_SUBSCRIPTION_LIMIT) {
          conn.send({ type: 'result', requestId, ok: false, error: 'E_LIMIT_EXCEEDED' })
          return
        }
        subs.add(key)
        this.webPluginSubs.set(conn.id, subs)
        this.retainPluginSub(key, { clientId, ...ids })
      }
    } else if (subs.delete(key)) {
      if (subs.size === 0) this.webPluginSubs.delete(conn.id)
      this.releasePluginSub(key)
    }
    conn.send({ type: 'result', requestId, ok: true })
  }

  /** 订阅引用 +1；首个订阅者才向客户端下发 `plugin.subscribe` */
  private retainPluginSub(
    key: string,
    ids: { clientId: string; pluginId: string; panelId: string },
  ): void {
    const existing = this.pluginRefs.get(key)
    if (existing !== undefined) {
      existing.count += 1
      return
    }
    this.pluginRefs.set(key, { ...ids, count: 1 })
    this.clientConns
      .get(ids.clientId)
      ?.send({ type: 'cmd', cmd: this.pluginSubscriptionCommand('subscribe', ids) })
  }

  /** 订阅引用 -1；归零时向客户端下发 `plugin.unsubscribe` 并摘除记账 */
  private releasePluginSub(key: string): void {
    const entry = this.pluginRefs.get(key)
    if (entry === undefined) return
    entry.count -= 1
    if (entry.count > 0) return
    this.pluginRefs.delete(key)
    this.clientConns
      .get(entry.clientId)
      ?.send({ type: 'cmd', cmd: this.pluginSubscriptionCommand('unsubscribe', entry) })
  }

  private pluginSubscriptionCommand(
    action: 'subscribe' | 'unsubscribe',
    ids: { pluginId: string; panelId: string },
  ): CenterCommand {
    const requestId = `plugin-${action}-${randomBytes(6).toString('hex')}`
    return action === 'subscribe'
      ? { kind: 'plugin.subscribe', requestId, pluginId: ids.pluginId, panelId: ids.panelId }
      : { kind: 'plugin.unsubscribe', requestId, pluginId: ids.pluginId, panelId: ids.panelId }
  }

  /** 入站 id 形状守卫：两个 id 都是非空短字符串（畸形帧整体拒绝） */
  private pluginIdsOf(message: {
    pluginId: unknown
    panelId: unknown
  }): { pluginId: string; panelId: string } | undefined {
    const { pluginId, panelId } = message
    if (typeof pluginId !== 'string' || pluginId === '' || pluginId.length > 128) return undefined
    if (typeof panelId !== 'string' || panelId === '' || panelId.length > 128) return undefined
    return { pluginId, panelId }
  }

  /** 目录命中判定：无目录 = E_UNSUPPORTED；目录里没有该插件 / 面板 = E_PANEL_NOT_FOUND */
  private pluginPanelError(
    clientId: string,
    ids: { pluginId: string; panelId: string },
  ): string | undefined {
    const plugins = this.statusByClient.get(clientId)?.plugins
    if (plugins === undefined) return 'E_UNSUPPORTED'
    const plugin = plugins.find((item) => item.id === ids.pluginId)
    if (plugin === undefined || !plugin.panels.some((item) => item.id === ids.panelId)) {
      return 'E_PANEL_NOT_FOUND'
    }
    return undefined
  }

  /** 每秒调用上限（滑动窗口；超限只拒绝当次，不清空窗口） */
  private allowPluginCall(webConnId: string): boolean {
    const now = Date.now()
    const recent = (this.pluginCallLog.get(webConnId) ?? []).filter((at) => now - at < 1000)
    if (recent.length >= CENTER_PLUGIN_CALL_PER_SECOND) {
      this.pluginCallLog.set(webConnId, recent)
      return false
    }
    recent.push(now)
    this.pluginCallLog.set(webConnId, recent)
    return true
  }

  /** 插件面板的授权口径：**只认设备属主**，管理员也不跨用户（插件内容是个人数据） */
  private authorizeOwner(conn: WebConn, clientId: string): string | undefined {
    const record = this.deps.clients.get(clientId)
    if (record === undefined) return 'E_CLIENT_NOT_FOUND'
    if (record.ownerUserId !== conn.user.id) return 'E_FORBIDDEN'
    return undefined
  }

  /**
   * 通用命令转发：授权 → 在线 → 白名单预检 → 记 pending → 发给客户端。
   * `precheckError` 由调用方传入（config.update 的白名单预检），非空直接回执。
   */
  private forwardCommand(
    conn: WebConn,
    clientId: string,
    cmd: CenterCommand,
    precheckError?: string,
    onSettled?: (ok: boolean, data?: unknown, error?: string) => void,
  ): void {
    const requestId = cmd.requestId
    const denial = precheckError ?? this.authorize(conn, clientId)
    if (denial !== undefined) {
      conn.send({ type: 'result', requestId, ok: false, error: denial })
      onSettled?.(false, undefined, denial)
      return
    }
    const target = this.clientConns.get(clientId)
    if (target === undefined) {
      conn.send({ type: 'result', requestId, ok: false, error: 'E_CLIENT_OFFLINE' })
      onSettled?.(false, undefined, 'E_CLIENT_OFFLINE')
      return
    }
    // 会话类命令顺带补记会话属主（create 之外的入口防御：直接打到未 create 的会话时，
    // input / activate / visibility / setPermission / setProject 同款处理）
    if (
      SESSION_OWNER_KINDS.has(cmd.kind) &&
      'sessionId' in cmd &&
      !this.sessionOwners.has(cmd.sessionId)
    ) {
      this.sessionOwners.set(cmd.sessionId, { userId: conn.user.id, clientId })
    }
    const key = pendingKey(conn.id, requestId)
    // 超时按命令分级：语音要等本机 provider（30s 级 → 60s）；文件下发要等整份文件落盘
    // （可达 1 GB → 30 分钟）；带附件的 session.input 要等客户端下载多张图片（→ 5 分钟）；
    // 其余（会话数据 / 配置）毫秒级，15s 足够。
    const timeoutMs = pendingTimeoutMs(cmd)
    const timer = setTimeout(() => {
      const current = this.pending.get(key)
      // 只回收自己那一条：同一条网页连接复用同一个 requestId 时（协议上允许），
      // 迟到的旧定时器不能把新条目的 pending 删掉（否则新命令的回执会被静默丢弃）
      if (current === undefined || current.timer !== timer) return
      this.pending.delete(key)
      conn.send({ type: 'result', requestId, ok: false, error: 'E_CLIENT_TIMEOUT' })
      current.onSettled?.(false, undefined, 'E_CLIENT_TIMEOUT')
    }, timeoutMs)
    this.pending.set(key, { webConnId: conn.id, clientId, requestId, timer, onSettled })
    target.send({ type: 'cmd', cmd })
  }

  /**
   * 取回并清除一条待回执（P1-03）。
   *
   * 回执只带 `requestId`（协议形状不变，客户端无需知道网页连接 id），因此这里按
   * **（发起客户端, requestId）** 首个匹配取回：条目里记着命令转发给的是哪台客户端，
   * 别的客户端拿着猜到的 requestId 发 result 匹配不到任何条目，直接丢弃（跨租户伪造注入被封堵）。
   * 两条页签用同一个 requestId 打同一台客户端时各有一条条目，按插入顺序（= 命令顺序）
   * 逐条配对，互不串扰。
   */
  private settlePending(clientId: string, requestId: string): PendingEntry | undefined {
    for (const [key, entry] of this.pending) {
      if (entry.clientId !== clientId || entry.requestId !== requestId) continue
      this.pending.delete(key)
      return entry
    }
    return undefined
  }

  /** 授权判定：客户端必须存在（登记表），且是本人名下或管理员。 */
  private authorize(conn: WebConn, clientId: string): string | undefined {
    const record = this.deps.clients.get(clientId)
    if (record === undefined) return 'E_CLIENT_NOT_FOUND'
    if (conn.user.role !== 'admin' && record.ownerUserId !== conn.user.id) {
      return 'E_FORBIDDEN'
    }
    return undefined
  }

  /**
   * 远程配置白名单预检（docs/12 §6.2）：只允许已登记前缀的路径，整条拒绝。
   *
   * ⚠️ 入站消息的**运行时形状无人校验**（server.ts 是盲转型），因此这里必须自己守形状：
   * 缺 `patch`（undefined）或 `patch: null` 会让 `Object.keys()` 抛 TypeError，异常一旦
   * 逃出事件监听器就是 uncaughtException（全仓没有进程级兜底）= 整个服务器退出（P0-01）；
   * 数组虽然不抛，但也不是合法的 patch（下标会被当成配置路径），同款拒绝。
   */
  private checkPatch(patch: unknown): string | undefined {
    if (!isRecord(patch)) return 'E_INVALID_PATCH'
    const allowed = CENTER_REMOTE_CONFIG_PREFIXES as readonly string[]
    for (const path of Object.keys(patch)) {
      if (!allowed.some((prefix) => path === prefix || path.startsWith(`${prefix}.`))) {
        return `E_FORBIDDEN_PATH: ${path}`
      }
    }
    return undefined
  }

  // ─────────────── 客户端 → 网页 ───────────────

  handleClientMessage(clientId: string, message: CenterClientMessage): void {
    switch (message.type) {
      case 'result': {
        // requestId 非字符串（畸形帧）在运行时是可能的：盲查 pending 会拿到 undefined → 无害，
        // 但形状守卫在这里一并做掉，语义更清楚
        if (typeof message.requestId !== 'string') return
        const entry = this.settlePending(clientId, message.requestId)
        if (entry !== undefined) {
          clearTimeout(entry.timer)
          const target = this.webConns.get(entry.webConnId)
          if (target !== undefined) {
            const payload: CenterWebServerMessage = {
              type: 'result',
              requestId: message.requestId,
              ok: message.ok,
              ...(message.data === undefined ? {} : { data: message.data }),
              ...(message.error === undefined ? {} : { error: message.error }),
            }
            target.send(payload)
          }
          entry.onSettled?.(message.ok, message.data, message.error)
        }
        break
      }
      case 'session.event': {
        const owner = this.sessionOwners.get(message.sessionId)
        // 属主回落：客户端本地已存在的历史 center- 会话没有 sessionOwners 记录
        // （网页端 session.list 枚举后仍要看它们的事件流），回落用客户端登记表的属主；
        // 客户端不在登记表才丢弃（仍按「属主 + 管理员」规则路由）。
        const ownerId = owner?.userId ?? this.deps.clients.get(clientId)?.ownerUserId
        if (ownerId === undefined) return
        for (const web of this.webConns.values()) {
          if (web.user.role !== 'admin' && web.user.id !== ownerId) continue
          web.send({
            type: 'client.event',
            clientId,
            sessionId: message.sessionId,
            event: message.event,
          })
        }
        // 任务完成 / 出错推送（docs/12 §15.3）：**仅会话创建者**（sessionOwners 记账），
        // 不发给全体管理员（避免spam）；偏好 sessionDone 默认关。未记账的会话不推。
        const eventType = (message.event as { type?: unknown } | undefined)?.type
        if (eventType === 'done' || eventType === 'error') {
          const creator = this.sessionOwners.get(message.sessionId)?.userId
          if (creator !== undefined) {
            const clientName = this.deps.clients.get(clientId)?.name ?? clientId
            this.pushNotify([creator], {
              kind: eventType,
              title: eventType === 'done' ? '任务完成' : '任务出错',
              body: `${clientName}：远程会话已${eventType === 'done' ? '完成' : '出错'}`,
              collapseKey: `aurora-${eventType}-${message.sessionId}`,
              ttlMs: 3600_000,
              data: { kind: eventType, clientId, sessionId: message.sessionId },
            })
          }
        }
        break
      }
      case 'confirm.request': {
        // 确认卡转发：按客户端登记表的属主 + 全部管理员路由（与 file.received 同款；
        // 不在线就没有收方，客户端自带 60s 超时按拒绝收尾）
        //
        // ⚠️ 形状守卫（P1-02）：`{"type":"confirm.request"}` 这种缺 request 的畸形帧
        // 会让 `message.request.sessionId` 抛 TypeError，异常逃出监听器即进程退出
        // （与 P0-01 同族）。非纯对象直接丢弃 —— 客户端→网页这条链没有 requestId，
        // 回不了错误帧，忽略就是协议允许的收尾方式。
        if (!isRecord(message.request)) return
        const record = this.deps.clients.get(clientId)
        if (record === undefined) return
        const confirmRequest = message.request as unknown as ConfirmRequestPayload
        // 待办快照登记（docs/12 §15.4）：只供 App 冷启动对账，不向网页回放
        const confirmExpiresMs = Date.parse(confirmRequest.expiresAt)
        if (
          typeof confirmRequest.confirmId === 'string' &&
          Number.isFinite(confirmExpiresMs) &&
          confirmExpiresMs > Date.now()
        ) {
          this.pendingConfirms.set(confirmRequest.confirmId, {
            clientId,
            sessionId: typeof confirmRequest.sessionId === 'string' ? confirmRequest.sessionId : '',
            request: confirmRequest,
            expiresAtMs: confirmExpiresMs,
          })
        }
        for (const web of this.webConns.values()) {
          if (web.user.role !== 'admin' && web.user.id !== record.ownerUserId) continue
          web.send({
            type: 'confirm.request',
            clientId,
            sessionId: message.request.sessionId,
            request: message.request,
          })
        }
        // 推送（docs/12 §15.3）：TTL 对齐 60s 窗口剩余，离线缓存过期即丢
        this.pushNotify(this.recipientsOf(clientId), {
          kind: 'confirm',
          title: 'Aurora 请求确认',
          body: `${record.name}：敏感操作待批准`,
          collapseKey: `aurora-confirm-${String(confirmRequest.confirmId ?? '')}`,
          ttlMs: Number.isFinite(confirmExpiresMs)
            ? Math.max(1000, confirmExpiresMs - Date.now())
            : 60_000,
          data: {
            kind: 'confirm',
            clientId,
            sessionId: typeof confirmRequest.sessionId === 'string' ? confirmRequest.sessionId : '',
            confirmId: String(confirmRequest.confirmId ?? ''),
            expiresAt: String(confirmRequest.expiresAt ?? ''),
          },
        })
        break
      }
      case 'ask.request': {
        // 提问卡转发（v0.3.3）：路由与形状守卫都与 confirm.request 同款（属主 + 全部管理员；
        // 缺 request 的畸形帧直接丢弃，不抛 TypeError 逃出监听器）。多一步登记 `pendingAsks`：
        // 网页刷新后还能看到未过期的提问（见 sendPendingAsksTo）。
        if (!isRecord(message.request)) return
        const record = this.deps.clients.get(clientId)
        if (record === undefined) return
        const request = message.request as unknown as AskUserRequestPayload
        if (this.isExpired(request.expiresAt)) return
        // sessionId 取请求体里的（客户端消息本身不带它——request 就是 `AskUserRequest` 原文）
        const sessionId = typeof request.sessionId === 'string' ? request.sessionId : ''
        this.pendingAsks.set(request.requestId, { clientId, sessionId, request })
        for (const web of this.webConns.values()) {
          if (web.user.role !== 'admin' && web.user.id !== record.ownerUserId) continue
          web.send({
            type: 'ask.request',
            clientId,
            sessionId,
            request,
          })
        }
        // 推送（docs/12 §15.3）：TTL 对齐 180s 窗口剩余（expiresAt 是毫秒时间戳）
        this.pushNotify(this.recipientsOf(clientId), {
          kind: 'ask',
          title: 'Aurora 向你提问',
          body: `${record.name}：等待你的回答`,
          collapseKey: `aurora-ask-${request.requestId}`,
          ttlMs: Math.max(1000, request.expiresAt - Date.now()),
          data: {
            kind: 'ask',
            clientId,
            sessionId,
            requestId: request.requestId,
            expiresAt: String(request.expiresAt),
          },
        })
        break
      }
      case 'ask.settled': {
        // 提问已在客户端结算（本轮，docs/12 §5）：摘除 pendingAsks 并广播，网页卡立刻收起。
        //
        // 形状守卫（与 P0-01 同族）：字段缺失 / 类型不对一律静默丢弃 ——
        // 客户端→网页这条链没有 requestId 可回错误帧，忽略就是协议允许的收尾方式。
        if (typeof message.requestId !== 'string' || message.requestId === '') return
        const pendingAsk = this.pendingAsks.get(message.requestId)
        // 只受理**这台客户端**登记过的那条：别的客户端拿猜到的 requestId 伪造结算
        // 会把别人还没答的卡片提前收掉（跨租户干扰）。登记表里没有 = 已结算过或从没登记，
        // 幂等丢弃。
        if (pendingAsk === undefined || pendingAsk.clientId !== clientId) return
        this.pendingAsks.delete(message.requestId)
        const record = this.deps.clients.get(clientId)
        if (record === undefined) return
        const outcome = normalizeSettleOutcome(message.outcome)
        // 作答是**不可信入站数据**：非数组 / 元素非字符串一律丢弃（畸形帧不得让下游
        // 渲染层拿到意外形状；只读卡拿不到答案就只显示结算原因）
        const answers = stringArrayOf(message.answers)
        const answersByQuestion = stringMatrixOf(message.answersByQuestion)
        for (const web of this.webConns.values()) {
          if (web.user.role !== 'admin' && web.user.id !== record.ownerUserId) continue
          web.send({
            type: 'ask.settled',
            clientId,
            sessionId: pendingAsk.sessionId,
            requestId: message.requestId,
            outcome,
            ...(answers === undefined ? {} : { answers }),
            ...(answersByQuestion === undefined ? {} : { answersByQuestion }),
          })
        }
        break
      }
      case 'status': {
        this.statusByClient.set(clientId, message.status)
        for (const web of this.webConns.values()) {
          const record = this.deps.clients.get(clientId)
          if (web.user.role !== 'admin' && record?.ownerUserId !== web.user.id) continue
          web.send({ type: 'client.status', clientId, status: message.status })
        }
        break
      }
      case 'plugin.event': {
        // 插件面板推送（docs/12 §6.5）：形状 / 上限守卫 → 只投给**订阅了该面板且是属主**
        // 的网页连接（管理员也只在他是属主时收到）。客户端→网页没有 requestId，畸形帧忽略。
        const ids = this.pluginIdsOf(message)
        if (ids === undefined || typeof message.event !== 'string' || message.event === '') return
        if (message.event.length > PLUGIN_NAME_MAX) return
        if (message.payload !== undefined) {
          const bytes = jsonByteLength(message.payload)
          if (bytes === undefined || bytes > CENTER_PLUGIN_EVENT_MAX_BYTES) return
        }
        const record = this.deps.clients.get(clientId)
        if (record === undefined) return
        const key = pluginSubKey(clientId, ids.pluginId, ids.panelId)
        for (const web of this.webConns.values()) {
          if (web.user.id !== record.ownerUserId) continue
          if (!this.webPluginSubs.get(web.id)?.has(key)) continue
          web.send({
            type: 'plugin.event',
            clientId,
            pluginId: ids.pluginId,
            panelId: ids.panelId,
            event: message.event,
            ...(message.payload === undefined ? {} : { payload: message.payload }),
          })
        }
        break
      }
      case 'hello':
      default:
        break // hello 在握手期已处理；未知类型忽略
    }
  }

  // ─────────────── 快照 ───────────────

  /**
   * 文件到达通知（`/api/ingest/files` 上传完成后调用，docs/12 §5）：
   * 发给属主与全部管理员（server.ts 已知属主，这里只管路由）。
   */
  broadcastFileReceived(
    record: {
      fileId: string
      clientId: string
      name: string
      size: number
      note?: string
      at: string
    },
    ownerUserId: string,
  ): void {
    for (const web of this.webConns.values()) {
      if (web.user.role !== 'admin' && web.user.id !== ownerUserId) continue
      web.send({
        type: 'file.received',
        fileId: record.fileId,
        clientId: record.clientId,
        name: record.name,
        size: record.size,
        ...(record.note === undefined ? {} : { note: record.note }),
        at: record.at,
      })
    }
    // 推送（docs/12 §15.3）：文件名进正文（用户自己的数据，属主可见面不变）
    const clientName = this.deps.clients.get(record.clientId)?.name ?? record.clientId
    this.pushNotify(this.recipientsOf(record.clientId), {
      kind: 'file',
      title: '收到文件',
      body: `${clientName}：${record.name}`,
      collapseKey: `aurora-file-${record.fileId}`,
      ttlMs: 3600_000,
      data: { kind: 'file', clientId: record.clientId, fileId: record.fileId },
    })
  }

  // ─────────────── 鸿蒙遥控台接入（docs/12 §15）───────────────

  /** 推送收方：属主 + 全部管理员（含离线）；依赖未注入 = 空集（无推送） */
  private recipientsOf(clientId: string): string[] {
    return this.deps.pushRecipients?.(clientId) ?? []
  }

  /**
   * 推送投递的统一入口：**harmony 在线抑制**（收方此刻有手机活连接 → WS 已直投，
   * 不再发系统推送；PC 网页在线不抑制）+ 异常兜底（推送绝不影响 WS 主链路）。
   */
  private pushNotify(userIds: string[], notification: PushNotification): void {
    if (this.deps.push === undefined || userIds.length === 0) return
    try {
      const harmonyOnline = new Set<string>()
      for (const web of this.webConns.values()) {
        if (web.clientKind === 'harmony') harmonyOnline.add(web.user.id)
      }
      const targets = userIds.filter((userId) => !harmonyOnline.has(userId))
      if (targets.length === 0) return
      this.deps.push.notify(targets, notification)
    } catch (error) {
      this.deps.logger?.warn('推送钩子失败', { kind: notification.kind, error: String(error) })
    }
  }

  /**
   * 待办快照（GET /api/pending，docs/12 §15.4）：未过期的确认卡 + 提问卡，
   * 属主 + 管理员口径同 buildClientInfos；供 App 冷启动对账（网页端行为不变）。
   * 带 clientId 时先校验可见性；总量上限 CENTER_PENDING_SNAPSHOT_LIMIT。
   */
  pendingSnapshot(
    user: Pick<UserRecord, 'id' | 'role'>,
    clientId?: string,
  ): { ok: true; snapshot: CenterPendingSnapshot } | { ok: false; error: string } {
    if (clientId !== undefined && clientId !== '') {
      const record = this.deps.clients.get(clientId)
      if (record === undefined) return { ok: false, error: 'E_CLIENT_NOT_FOUND' }
      if (user.role !== 'admin' && record.ownerUserId !== user.id) {
        return { ok: false, error: 'E_FORBIDDEN' }
      }
    }
    const now = Date.now()
    const visible = (ownerClientId: string): boolean => {
      if (clientId !== undefined && clientId !== '' && ownerClientId !== clientId) return false
      const record = this.deps.clients.get(ownerClientId)
      if (record === undefined) return false
      return user.role === 'admin' || record.ownerUserId === user.id
    }
    const snapshot: CenterPendingSnapshot = { confirms: [], asks: [] }
    let total = 0
    for (const [confirmId, entry] of [...this.pendingConfirms]) {
      if (entry.expiresAtMs <= now) {
        this.pendingConfirms.delete(confirmId)
        continue
      }
      if (!visible(entry.clientId) || total >= CENTER_PENDING_SNAPSHOT_LIMIT) continue
      snapshot.confirms.push({
        clientId: entry.clientId,
        sessionId: entry.sessionId,
        request: entry.request,
      })
      total += 1
    }
    for (const [requestId, entry] of [...this.pendingAsks]) {
      if (this.isExpired(entry.request.expiresAt)) {
        this.pendingAsks.delete(requestId)
        continue
      }
      if (!visible(entry.clientId) || total >= CENTER_PENDING_SNAPSHOT_LIMIT) continue
      snapshot.asks.push({
        clientId: entry.clientId,
        sessionId: entry.sessionId,
        request: entry.request,
      })
      total += 1
    }
    return { ok: true, snapshot }
  }

  /**
   * REST 快捷批复通道（POST /api/confirm/resolve、/api/ask/resolve，docs/12 §15.5）：
   * 挂一条**临时网页连接**走 handleWebMessage 既有管道（授权 / 离线 / 超时 / pending
   * 配对全部复用，不另写一套），捕获 result 回执后立即摘除。
   *
   * 默认 20s 兜底超时（正常路径由 forwardCommand 的 15s 定时器先回 E_CLIENT_TIMEOUT）；
   * 文件下发（file.send）可传更长的 timeoutMs（与 WS 的 30 分钟待回执同口径）；
   * 临时连接不参与 registerWeb 的快照回放，也不登记插件订阅。
   */
  runRestCommand(
    user: WebConn['user'],
    message: CenterWebMessage,
    timeoutMs = 20_000,
  ): Promise<CenterWebServerMessage> {
    const id = `rest-${randomBytes(6).toString('hex')}`
    const requestId = (message as { requestId?: unknown }).requestId
    const fallbackId = typeof requestId === 'string' ? requestId : ''
    return new Promise((resolve) => {
      let settled = false
      const cleanup = (): void => {
        clearTimeout(timer)
        this.webConns.delete(id)
      }
      const finish = (result: CenterWebServerMessage): void => {
        if (settled) return
        settled = true
        cleanup()
        resolve(result)
      }
      const timer = setTimeout(
        () => {
          finish({ type: 'result', requestId: fallbackId, ok: false, error: 'E_CLIENT_TIMEOUT' })
        },
        Math.max(1, timeoutMs),
      )
      const conn: WebConn = {
        id,
        user,
        send: (m) => {
          if (m.type === 'result') finish(m)
        },
      }
      this.webConns.set(id, conn)
      try {
        this.handleWebMessage(conn, message)
      } catch (error) {
        this.deps.logger?.warn('REST 命令处理失败', { error: String(error) })
        finish({ type: 'result', requestId: fallbackId, ok: false, error: 'E_INTERNAL' })
      }
    })
  }

  /** 网页端可见的客户端全量快照（在线状态 = 此刻有连接；属主或管理员可见）。 */
  buildClientInfos(user: Pick<UserRecord, 'id' | 'role'>): ClientInfo[] {
    const records =
      user.role === 'admin' ? this.deps.clients.list() : this.deps.clients.listFor(user.id)
    return records.map((record) => ({
      clientId: record.clientId,
      name: record.name,
      online: this.clientConns.has(record.clientId),
      version: record.version,
      platform: record.platform,
      mode: (this.statusByClient.get(record.clientId)?.mode ??
        record.lastMode) as ClientInfo['mode'],
      ownerUserId: record.ownerUserId,
      ownerUsername: this.deps.usernameOf(record.ownerUserId),
      lastSeenAt: record.lastSeenAt,
      firstSeenAt: record.firstSeenAt,
    }))
  }

  private broadcastClients(): void {
    for (const web of this.webConns.values()) {
      web.send({ type: 'clients', clients: this.buildClientInfos(web.user) })
    }
  }

  private sendStatusTo(web: WebConn): void {
    for (const [clientId, status] of this.statusByClient) {
      const record = this.deps.clients.get(clientId)
      if (web.user.role !== 'admin' && record?.ownerUserId !== web.user.id) continue
      web.send({ type: 'client.status', clientId, status })
    }
  }

  /**
   * 回放未过期的提问给刚连上的网页（v0.3.3，docs/12 §5）：路由规则与实时转发一致
   * （属主 + 全部管理员）。顺手清掉过期项——过期项没有任何收方，留着只会让 Map 长草。
   */
  private sendPendingAsksTo(web: WebConn): void {
    for (const [requestId, entry] of [...this.pendingAsks]) {
      if (this.isExpired(entry.request.expiresAt)) {
        this.pendingAsks.delete(requestId)
        continue
      }
      const record = this.deps.clients.get(entry.clientId)
      if (web.user.role !== 'admin' && record?.ownerUserId !== web.user.id) continue
      web.send({
        type: 'ask.request',
        clientId: entry.clientId,
        sessionId: entry.sessionId,
        request: entry.request,
      })
    }
  }

  /** `expiresAt` 是毫秒时间戳（`AskUserRequestPayload` 的形状）；非数字按已过期处理 */
  private isExpired(expiresAt: unknown): boolean {
    return typeof expiresAt !== 'number' || !Number.isFinite(expiresAt) || expiresAt <= Date.now()
  }

  /** 客户端断开时丢弃其属主会话的记账（防 Map 无限增长；网页端刷新列表后自然收尾） */
  dropClientSessions(clientId: string): void {
    for (const [sessionId, owner] of this.sessionOwners) {
      if (owner.clientId === clientId) this.sessionOwners.delete(sessionId)
    }
    // 未结算的提问也一并清（本轮）：客户端已经断开，那张卡永远不会有本地结算通知了；
    // 留着它会被新连上的网页端回放出来，点了必然得到 `E_CLIENT_OFFLINE`
    //（且客户端重连后是**新的** requestId，那条永远不会被对上）。
    for (const [requestId, entry] of this.pendingAsks) {
      if (entry.clientId === clientId) this.pendingAsks.delete(requestId)
    }
    // 待办快照同款清理（docs/12 §15.4）：客户端已断开，确认卡不会再有本地结算
    for (const [confirmId, entry] of this.pendingConfirms) {
      if (entry.clientId === clientId) this.pendingConfirms.delete(confirmId)
    }
  }
}
