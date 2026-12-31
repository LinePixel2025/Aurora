/**
 * Aurora Center 服务器（docs/12）：单端口同时服务
 * - REST `/api/*`（注册 / 登录、设备授权登录、客户端列表、文件列表 / 下载 / 删除）
 * - WS `/api/client`（Aurora 客户端长连：Bearer 客户端令牌，连接后第一条 hello 完成绑定）
 * - WS `/api/ws`（网页长连：`?token=` 登录令牌，升级期即校验）
 * - `/api/ingest/files`（客户端上传，流式落盘）
 * - 其余路径静态服务 Web UI（`dist-web/`）
 *
 * 不用 express：路由就十几条，手写 dispatch 少一层依赖面。鉴权失败的 REST 一律
 * `401 {"error":...}`；WS 在升级期 / hello 期直接关闭。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { randomBytes } from 'node:crypto'
import { createReadStream, promises as fs } from 'node:fs'
import { extname, join, normalize } from 'node:path'
import { WebSocketServer, type WebSocket } from 'ws'
import type {
  CenterServerMessage,
  CenterOfficialCapability,
  CenterWebServerMessage,
  ClientStatus,
  FileEntryInfo,
  Logger,
  ModeId,
} from '@aurora/shared'
import {
  CENTER_OFFICIAL_CAPABILITIES,
  CENTER_TRANSFER_LAN_MAX_BYTES,
  CENTER_TRANSFER_RELAY_ADMIN_MAX_BYTES,
  centerRelayMaxBytes,
} from '@aurora/shared'
import { AuthError, AuthStore, hashToken, type UserRecord } from './auth.js'
import {
  createLineWebAuth,
  LINEWEB_PATH,
  type LineWebAction,
  type LineWebOptions,
} from './lineweb-auth.js'
import { ClientRegistry } from './clients.js'
import { DeviceAuthStore } from './device.js'
import { FILE_PRUNE_INTERVAL_MS, FileStore, FileTooLargeError, formatFileLimit } from './files.js'
import { Hub, type ClientConn, type WebConn } from './hub.js'
import { ModelGateway } from './model-gateway.js'
import { ModelServicesStore } from './model-services.js'
import { createCenterPublicUrl } from './public-url.js'
import { ReleaseStore } from './releases.js'
import { PluginStore } from './plugins.js'
import { injectPluginPageBridge, pluginPageCsp, sanitizeRequestHost } from './plugin-page.js'
import { PushError, PushService, type PushSender } from './push.js'
import { createSecretBox } from './secrets.js'
import { UsageStore } from './usage.js'
import { serverVersion } from './version.js'

export interface CenterServerOptions {
  dataDir: string
  /** Web UI 构建产物目录（缺省不启用静态服务，测试用） */
  webDir?: string
  /**
   * 对外公网基址（可带反代子路径），例如 `https://example.com/center`。
   * 未配置时保持根路径与按请求 Host / X-Forwarded-* 推导的旧行为。
   */
  publicBaseUrl?: string
  lineWeb?: LineWebOptions | undefined
  /**
   * 服务器绝对单文件上限（字节，默认 1 GB）。实际额度按登录账号角色再收窄：
   * 普通用户 500 MB、管理员 1 GB（docs/12 §1 / §15.8）。
   */
  maxFileBytes?: number
  logger?: Logger
  /** 推送发送器注入（单测用假实现；缺省按 push-config.json 构造 AGC 发送器，docs/12 §15） */
  pushSender?: PushSender
  /**
   * 仅当直连来源是可信反向代理时开启：认证限速改用 X-Forwarded-For 的首个地址。
   * 未开启时忽略该请求头，避免直连客户端伪造源 IP。
   */
  trustProxy?: boolean
}

export interface RunningCenterServer {
  listen(port: number, host: string): Promise<{ port: number }>
  close(): Promise<void>
  readonly hub: Hub
}

const MAX_JSON_BODY = 2 * 1024 * 1024
const MAX_RELEASE_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024
/** 插件 zip 上传上限（与 `PluginStore` 的默认 20 MB 一致） */
const MAX_PLUGIN_UPLOAD_BYTES = 20 * 1024 * 1024
const HELLO_TIMEOUT_MS = 10_000
/*
 * 半开连接的判死节奏（2026-09-29 提速，用户反馈「客户端下线时 Center 更新太慢」）：
 * 每 `HEARTBEAT_INTERVAL_MS` 发一次 ping，连续 `HEARTBEAT_MISSES_ALLOWED` 次没收到 pong
 * 就 `terminate()` —— 最坏 2 × 15s = 30s 判离线（旧值 30s × 3 = 90s）。
 * 正常连接的 pong 是毫秒级回包，这两个值只影响"真死了"的那条路径。
 * 导出供单测钉住节奏（改这两个数必须同时改 docs/12 的时效表）。
 */
export const HEARTBEAT_INTERVAL_MS = 15_000
export const HEARTBEAT_MISSES_ALLOWED = 1
/*
 * 单帧上限（P2-14）：ws 默认的 100 MiB 意味着一条恶意帧就能让 `JSON.parse` 停顿秒级
 * 并吃掉上百 MB 内存，因此仍要显式设上限；超限帧由 ws 自己以 1009 关闭该连接
 * （见下面的 socket error 监听：那条 error 必须就地消费）。导出供单测钉住上限。
 *
 * v0.3.2 语音中转（docs/12 §6.4）把上限从 1 MiB 放宽到 16 MiB：`stt.transcribe` 的
 * 上行是最大约 10 MB 的 base64 音频（base64 膨胀后 ≈13.7 MiB，再加 JSON 包封留余量），
 * `tts.synthesize` 的回执（client → server 的 result）同样可能带数 MB base64 音频。
 * 沿用 1 MiB 会把语音链路在网关处以 1009 掐断（连接整个被关，不止丢一条命令）。
 * 两侧 WebSocketServer（clientWss / webWss）共用这一个值：上行与转发都要过得去。
 */
export const MAX_WS_PAYLOAD = 16 * 1024 * 1024
/*
 * 认证类端点的限速参数（P2-12）—— **参数集中在这一处**，便于按部署调参；
 * 计数键是源 IP，三个作用域各自独立（互不占用额度）。
 *
 * 默认只取 socket 地址（`req.socket.remoteAddress`），**不读可伪造的
 * `x-forwarded-for`**。容器只映射回环地址、由同机 Caddy 反代时显式开启
 * `trustProxy`，才采用该请求头首个地址；否则放到反代后面会让所有请求共用同一把限速键。
 *
 * 计数口径：`login` **只记失败**（密码错 / 用户不存在）—— 成功登录不消耗额度，否则正常
 * 用户连登几次就会被自己的成功挡在门外；穷举则全是失败，记失败足以拦住（5 次/分钟 =
 * 一天 7200 次，配合 scrypt 成本已是不可行量级）。`register` / `deviceStart` 两侧都记数。
 */
export const AUTH_RATE_LIMITS = {
  /** 登录：`/api/auth/login` 与 `/api/client/login` 共用一把（同一个密码校验面） */
  login: { max: 5, windowMs: 60_000 },
  /** 自助注册（批量建号防护；成功与失败都算一次） */
  register: { max: 10, windowMs: 60_000 },
  /** 设备授权 start（无需登录，防刷挑战表） */
  deviceStart: { max: 30, windowMs: 60_000 },
  /** 持久会话轮换（docs/12 §15.1）：不校验密码，单独一把；成功与失败都算一次 */
  refresh: { max: 60, windowMs: 60_000 },
} as const

/** 限速超限的回执（HTTP 429；WS 侧不涉及） */
export const RATE_LIMITED_ERROR = 'E_RATE_LIMITED'

/**
 * 滑动窗口计数器（内存、进程内）。只保存窗口内的时间戳，键上一条不剩时删键 ——
 * 否则 Map 会被一次性源 IP 撑大（P2-12 的限速自己变成内存问题）。
 */
class SlidingWindowLimiter {
  private readonly hits = new Map<string, number[]>()

  constructor(
    private readonly rule: { max: number; windowMs: number },
    private readonly now: () => number = Date.now,
  ) {}

  /** 该键当前是否已达上限（只读，不记账） */
  exceeded(key: string): boolean {
    return this.recent(key).length >= this.rule.max
  }

  /** 记一次（失败 / 一次请求） */
  record(key: string): void {
    const recent = this.recent(key)
    recent.push(this.now())
    this.hits.set(key, recent)
  }

  private recent(key: string): number[] {
    const threshold = this.now() - this.rule.windowMs
    const recent = (this.hits.get(key) ?? []).filter((at) => at > threshold)
    if (recent.length === 0) this.hits.delete(key)
    else this.hits.set(key, recent)
    return recent
  }
}

/** 限速键：直连部署取 socket 地址（见 AUTH_RATE_LIMITS 的口径说明） */
function sourceKeyOf(req: IncomingMessage, trustProxy: boolean): string {
  const socket = req.socket.remoteAddress ?? 'unknown'
  if (!trustProxy) return socket
  const raw = req.headers['x-forwarded-for']
  const value = Array.isArray(raw) ? raw[0] : raw
  return value?.split(',')[0]?.trim() || socket
}

/*
 * 服务器锁文件（P2-17）：CLI 的 users 写命令与运行中的服务器各自缓存整份 users.json，
 * 谁后写谁覆盖（CLI 侧的改密会被服务器下一次落盘静默回滚）。服务器在**监听成功后**创建
 * `<dataDir>/server.lock`、`close()` 时删除，并周期性刷新 mtime；CLI 据此判定"服务器在跑"。
 *
 * 陈旧锁：进程被 kill -9 / 断电时锁文件会残留。判定只看 mtime —— 服务器每
 * SERVER_LOCK_REFRESH_MS（15s）刷一次，mtime 超过 SERVER_LOCK_STALE_MS（60s）没动过
 * 即视为残留（= 无服务器，放行）。刷新周期必须显著小于陈旧窗口。
 */
export const SERVER_LOCK_FILE = 'server.lock'
export const SERVER_LOCK_STALE_MS = 60_000
export const SERVER_LOCK_REFRESH_MS = 15_000

export type ServerLockState = 'none' | 'running' | 'stale'

/** 锁文件绝对路径（CLI 与服务器共用这一处口径） */
export function serverLockPath(dataDir: string): string {
  return join(dataDir, SERVER_LOCK_FILE)
}

/**
 * 纯判定（无 I/O，供单测）：不存在 → `none`；存在且 mtime 在陈旧窗口内 → `running`;
 * 存在但 mtime 已超窗口 → `stale`（崩溃残留，按无服务器放行）。
 */
export function evaluateServerLock(input: {
  exists: boolean
  mtimeMs: number
  nowMs: number
}): ServerLockState {
  if (!input.exists) return 'none'
  return input.nowMs - input.mtimeMs > SERVER_LOCK_STALE_MS ? 'stale' : 'running'
}

/** 读盘判定（CLI 用）：读不到 / stat 失败一律按 `none`。 */
export async function inspectServerLock(
  dataDir: string,
  nowMs: number = Date.now(),
): Promise<ServerLockState> {
  try {
    const stat = await fs.stat(serverLockPath(dataDir))
    return evaluateServerLock({ exists: true, mtimeMs: stat.mtimeMs, nowMs })
  } catch {
    return 'none'
  }
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
}

/** 客户端 hello（协议见 packages/shared/src/center/protocol.ts；服务器只做宽松校验） */
interface HelloBody {
  clientId: string
  name: string
  version: string
  platform: string
  mode: ModeId
  capabilities: {
    session: boolean
    remoteConfig: boolean
    fileTransfer: boolean
    /** 支持随 `session.input` 接收图片附件（2026-10-18，docs/12 §5）；旧客户端缺省 false */
    inputAttachments: boolean
    /** 支持远程项目登记与目录浏览；旧客户端缺省 false */
    projectManagement?: boolean
    /** 支持受限远程续跑（session.resumeJob，阶段 03 T03.6，docs/12 §6.6）；旧客户端缺省 false */
    resumeJob?: boolean
  }
}

export function createCenterServer(options: CenterServerOptions): RunningCenterServer {
  const logger = options.logger
  const publicUrl = createCenterPublicUrl(options.publicBaseUrl)
  const auth = new AuthStore({ dataDir: options.dataDir, logger })
  const clients = new ClientRegistry({ dataDir: options.dataDir, logger })
  const absoluteMaxFileBytes = options.maxFileBytes ?? CENTER_TRANSFER_RELAY_ADMIN_MAX_BYTES
  /** 当前账号的中转上限 = min(服务器绝对上限, 角色上限) */
  const relayLimitFor = (role: UserRecord['role']): number =>
    Math.min(absoluteMaxFileBytes, centerRelayMaxBytes(role))
  const files = new FileStore({
    dataDir: options.dataDir,
    maxFileBytes: absoluteMaxFileBytes,
    logger,
  })
  const device = new DeviceAuthStore({ logger })
  const secretBox = createSecretBox(process.env['AURORA_CENTER_SECRET'])
  // 鸿蒙遥控台推送（docs/12 §15）：与官方模型共用主密钥、另开派生用途；
  // 主密钥缺失 / 未配置 AGC 时 available=false，服务器照常运行（降级口径同官方模型）
  const push = new PushService({
    dataDir: options.dataDir,
    secrets: createSecretBox(process.env['AURORA_CENTER_SECRET'], 'push'),
    logger,
    ...(options.pushSender === undefined ? {} : { sender: options.pushSender }),
  })
  const modelServices = new ModelServicesStore({
    dataDir: options.dataDir,
    secrets: secretBox,
    logger,
  })
  const usage = new UsageStore({ dataDir: options.dataDir, logger })
  let releaseBusy = false
  const releases = new ReleaseStore({
    dataDir: options.dataDir,
    logger,
    maxBytes: MAX_RELEASE_UPLOAD_BYTES,
  })
  // 插件市场（docs/14 §4）：与桌面安装器共用清单 schema；v1 无签名
  const plugins = new PluginStore({
    dataDir: options.dataDir,
    logger,
    publicUrl: (path) => publicUrl.url(path),
  })
  const modelGateway = new ModelGateway({
    services: modelServices,
    usage,
    secrets: secretBox,
    logger,
    ...(publicUrl.baseUrl === undefined ? {} : { publicUrl: (path) => publicUrl.url(path) }),
  })
  // 数据目录 config.json 的服务器自身开关（缺省放行）；init() 时读取一次
  let lineWeb: Awaited<ReturnType<typeof createLineWebAuth>> | undefined
  let allowRegistration = true
  let pruneTimer: NodeJS.Timeout | undefined
  let lockTimer: NodeJS.Timeout | undefined
  // 认证类端点限速（P2-12）：每个作用域一把，键是源 IP；只挡认证端点，不碰 WS 心跳与常规 API
  const limiters = {
    login: new SlidingWindowLimiter(AUTH_RATE_LIMITS.login),
    register: new SlidingWindowLimiter(AUTH_RATE_LIMITS.register),
    deviceStart: new SlidingWindowLimiter(AUTH_RATE_LIMITS.deviceStart),
    refresh: new SlidingWindowLimiter(AUTH_RATE_LIMITS.refresh),
    lineWebStart: new SlidingWindowLimiter(AUTH_RATE_LIMITS.deviceStart),
  }
  const hub = new Hub({
    clients,
    usernameOf: (userId) => auth.getUser(userId)?.username ?? '',
    serverVersion,
    logger,
    // `file.send` 转发前补齐 name/size（docs/12 §5）；查不到（已过期 / 已删）→ 命令回 E_NOT_FOUND
    fileLookup: (fileId) => {
      const record = files.get(fileId)
      return record === undefined
        ? undefined
        : { clientId: record.clientId, name: record.name, size: record.size }
    },
    // 推送（docs/12 §15.3）：收方 = 属主 + 全部管理员（含离线）；hub 再做 harmony 在线抑制
    push,
    pushRecipients: (clientId) => {
      const ids = new Set<string>()
      const owner = clients.get(clientId)?.ownerUserId
      if (owner !== undefined) ids.add(owner)
      for (const account of auth.listUsers()) {
        if (account.role === 'admin') ids.add(account.id)
      }
      return [...ids]
    },
  })

  const http: Server = createServer((req, res) => {
    void dispatch(req, res).catch((error) => {
      // 剥掉查询串：?token= 的登录令牌（文件下载直链场景）不能进日志
      logger?.error('请求处理失败', {
        url: (req.url ?? '').split('?')[0],
        error: String(error),
      })
      if (!res.headersSent) sendJson(res, 500, { error: 'E_INTERNAL' })
    })
  })
  // 大文件中转（500 MB / 1 GB）与 file.send 回执都可能远超 Node 默认的 300s
  // requestTimeout；放宽到 2 小时。慢头攻击仍由默认 60s 的 headersTimeout 兜住。
  http.requestTimeout = 2 * 60 * 60 * 1000
  const clientWss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD })
  const webWss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD })
  /** 已升级、还没完成 hello 的客户端连接：socket → 客户端令牌 */
  const pendingHello = new Map<WebSocket, string>()

  /**
   * ws 层的 `'error'` 必须**就地消费**：EventEmitter 上没有 `'error'` 监听时，
   * `emit('error')` 会直接抛成 uncaughtException（全仓没有进程级兜底 = 服务器退出）。
   * 触发它的现实路径：单帧超过 maxPayload（ws 报 `Max payload size exceeded` 后以 1009
   * 关闭该连接）、协议帧畸形等 —— 都只该影响这一条连接（P2-14 / P0-01 的兜底）。
   */
  function watchSocketErrors(ws: WebSocket, describe: () => Record<string, unknown>): void {
    ws.on('error', (error: Error) => {
      logger?.warn('WS 连接错误', { ...describe(), error: String(error) })
    })
  }

  http.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (url.pathname === '/api/ws') {
      const user = auth.verifyWebSession(url.searchParams.get('token') ?? '')
      if (user === undefined) {
        socket.destroy()
        return
      }
      webWss.handleUpgrade(req, socket, head, (ws) => attachWebSocket(ws, user))
      return
    }
    if (url.pathname === '/api/client') {
      const token = bearerOf(req)
      if (token === '') {
        socket.destroy()
        return
      }
      // ⚠️ ws 库的约定：手动 handleUpgrade 时回调**替代**了 'connection' 事件
      // （库里只有自动挂 upgrade 监听的那条路径才会 emit('connection')），
      // 因此这里直接进入会话流程，不依赖 'connection' 事件。
      clientWss.handleUpgrade(req, socket, head, (ws) => beginClientSession(ws, token))
      return
    }
    socket.destroy()
  })

  // ─────────────── 客户端连接（hello → 配对 → 常规消息） ───────────────

  function beginClientSession(ws: WebSocket, token: string): void {
    pendingHello.set(ws, token)
    // 10s 内没发合法 hello 就断开：不让半开连接挂着
    const helloTimer = setTimeout(() => {
      if (pendingHello.has(ws)) {
        pendingHello.delete(ws)
        ws.close(4002, 'E_HELLO_TIMEOUT')
      }
    }, HELLO_TIMEOUT_MS)
    helloTimer.unref?.()

    // ⚠️ 竞态防线：hello 校验是异步的（令牌哈希查表 + 落盘绑定），期间客户端发来的
    // status / result 若无人监听就**永久丢失**（真实连接器在 open 后立刻连发 hello +
    // status）。这里先挂统一监听把"未注册期"的消息排队，注册完成后回放。
    const queuedBeforeRegister: Array<Record<string, unknown>> = []
    let registeredClient = ''
    let pongHook: () => void = () => {}

    /**
     * 交给 hub 处理一条客户端消息。**必须 try/catch**：协议类型在运行时被盲转型，
     * 畸形帧（缺字段 / 错型）会让处理链抛错，异常逃出 `'message'` 监听器即
     * uncaughtException → 整个服务器退出（P0-01 / P1-02，全仓没有进程级兜底）。
     * 单条消息出错只记日志：该命令的网页端会走 15s 超时（E_CLIENT_TIMEOUT）自然收尾。
     */
    const dispatchClientMessage = (parsed: Record<string, unknown>): void => {
      try {
        hub.handleClientMessage(
          registeredClient,
          parsed as Parameters<Hub['handleClientMessage']>[1],
        )
      } catch (error) {
        logger?.error('处理客户端 WS 消息失败', {
          clientId: registeredClient,
          error: String(error),
        })
      }
    }

    watchSocketErrors(ws, () => ({ clientId: registeredClient }))
    ws.on('message', (data) => {
      const parsed = parseMessage(data)
      if (parsed === undefined || parsed['type'] === 'hello') return
      if (parsed['type'] === 'pong') {
        pongHook()
        return
      }
      if (registeredClient === '') {
        queuedBeforeRegister.push(parsed)
        return
      }
      dispatchClientMessage(parsed)
    })

    ws.once('message', (data) => {
      clearTimeout(helloTimer)
      const hello = parseMessage(data)
      if (hello?.['type'] !== 'hello' || !isRecord(hello?.['hello'])) {
        pendingHello.delete(ws)
        ws.close(4003, 'E_BAD_MESSAGE')
        return
      }
      const body = readHello(hello['hello'])
      if (body === undefined) {
        pendingHello.delete(ws)
        ws.close(4003, 'E_BAD_MESSAGE')
        return
      }
      void auth
        .verifyClientToken(token, body.clientId)
        .then(async (pair) => {
          pendingHello.delete(ws)
          if (pair === undefined) {
            ws.close(4001, 'E_UNAUTHORIZED')
            return
          }
          await clients.upsert({
            clientId: body.clientId,
            name: body.name,
            ownerUserId: pair.userId,
            version: body.version,
            platform: body.platform,
            mode: body.mode,
          })
          // 先挂常规消息监听（hello 被过滤、命令类消息到 registerClient 前无害），
          // 再注册进 hub：保证 welcome 发出前监听已就位
          let missedPongs = 0
          const conn = makeClientConn(ws, body.clientId)
          conn.bind()
          hub.registerClient(conn, helloToStatus(body))
          // 统一监听切换到"已注册"：pong 归心跳计数、排队的消息按序回放
          pongHook = (): void => {
            missedPongs = 0
          }
          registeredClient = body.clientId
          for (const pending of queuedBeforeRegister.splice(0)) {
            dispatchClientMessage(pending)
          }
          logger?.info('客户端已连接', { clientId: body.clientId, name: body.name })
          /*
           * 心跳：`HEARTBEAT_INTERVAL_MS` 一次 ping，连续 `HEARTBEAT_MISSES_ALLOWED` 次无 pong 判死。
           *
           * 半开连接（拔网线 / 休眠 / 进程被硬杀）只能靠这条兜底把设备**标成离线** ——
           * 网页端看到的「在线」就是这一刻还有没有连接（`hub.clientConns`），所以判死有多快，
           * 「下线」就有多快。旧值 30s × 3 拍 = 最坏 90s，用户实测反馈「下线太慢」；
           * 现在 15s × 2 拍 = 最坏 30s（正常网络的 pong 在毫秒级回来，不会误杀）。
           */
          const heartbeat = setInterval(() => {
            missedPongs += 1
            if (missedPongs > HEARTBEAT_MISSES_ALLOWED) {
              logger?.info('客户端心跳超时，已断开', {
                clientId: body.clientId,
                missedPongs,
              })
              ws.terminate()
              return
            }
            try {
              ws.send(JSON.stringify({ type: 'ping' } satisfies CenterServerMessage))
            } catch {
              /* 发送失败等 close/terminate 收尾 */
            }
          }, HEARTBEAT_INTERVAL_MS)
          heartbeat.unref?.()
          ws.once('close', () => clearInterval(heartbeat))
        })
        .catch((error) => {
          pendingHello.delete(ws)
          logger?.error('客户端配对失败', { error: String(error) })
          ws.close(4001, 'E_UNAUTHORIZED')
        })
    })
  }

  function makeClientConn(ws: WebSocket, clientId: string): ClientConn & { bind(): void } {
    const conn: ClientConn & { bind(): void } = {
      clientId,
      send: (message) => ws.send(JSON.stringify(message)),
      close: () => ws.close(),
      // 消息监听由 beginClientSession 的统一监听负责（防配对异步窗口丢消息）；
      // bind 只负责注册后的清理钩子
      bind: () => {
        ws.on('close', () => {
          // 身份校验：只有"当前这条连接"关掉才算真断开 —— 旧连接的迟到 close 既不能删掉
          // 同 clientId 的新连接（见 hub.removeClient），也不能顺手清掉新连接名下的会话属主记账
          if (!hub.removeClient(clientId, conn)) return
          hub.dropClientSessions(clientId)
          logger?.info('客户端已断开', { clientId })
        })
      },
    }
    return conn
  }

  function helloToStatus(hello: HelloBody): ClientStatus {
    return {
      mode: hello.mode,
      version: hello.version,
      platform: hello.platform,
      // hello 只带能力位；完整的 agent 状态由客户端连上后的第一条 `status` 覆盖
      agent: {
        permissionMode: '',
        tools: { enabled: false, files: false, search: false, open: false, terminal: false },
      },
      center: {
        allowRemoteSession: hello.capabilities.session,
        allowRemoteConfig: hello.capabilities.remoteConfig,
        allowFileTransfer: hello.capabilities.fileTransfer,
        // 能力位随 hello 上报（旧客户端缺省 false）；真实 `status` 到达后整体覆盖
        inputAttachments: hello.capabilities.inputAttachments,
        projectManagement: hello.capabilities.projectManagement,
        // 受限远程续跑能力位（阶段 03，docs/12 §6.6）：旧客户端缺省 false，真实 status 到达后覆盖
        ...(hello.capabilities.resumeJob === true ? { resumeJob: true } : {}),
      },
      // 同 agent：占位快照，客户端连上后的第一条 `status` 会整体覆盖（含生效 LLM）
      llm: { activeProviderId: '', model: '', reasoningEffort: 'auto' },
    }
  }

  // ─────────────── 网页连接 ───────────────

  let webConnSeq = 0

  function attachWebSocket(ws: WebSocket, user: UserRecord): void {
    webConnSeq += 1
    const conn: WebConn = {
      id: `w-${webConnSeq}`,
      user: { id: user.id, username: user.username, role: user.role },
      send: (message) => ws.send(JSON.stringify(message)),
      // 缺省 web；鸿蒙 App 连上后发 web.hello 首帧把自己标成 harmony（docs/12 §15.4）
      clientKind: 'web',
    }
    hub.registerWeb(conn)
    watchSocketErrors(ws, () => ({ webConnId: conn.id, userId: conn.user.id }))
    ws.on('message', (data) => {
      let parsed: Record<string, unknown> | undefined
      try {
        parsed = parseMessage(data)
        if (parsed === undefined) return
        hub.handleWebMessage(conn, parsed as Parameters<Hub['handleWebMessage']>[1])
      } catch (error) {
        // 同客户端侧：畸形消息的异常**不得穿透到进程级**（P0-01）。能定位到 requestId
        // 就回一帧错误回执（网页端不必干等 30s 超时），否则只记日志。
        logger?.error('处理网页 WS 消息失败', { webConnId: conn.id, error: String(error) })
        const requestId = parsed?.['requestId']
        if (typeof requestId === 'string') {
          try {
            conn.send({ type: 'result', requestId, ok: false, error: 'E_INTERNAL' })
          } catch {
            /* 连接已断开：close 处理会收尾 */
          }
        }
      }
    })
    ws.on('close', () => hub.removeWeb(conn.id))
  }

  // ─────────────── REST ───────────────

  async function handleLineWeb(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    const session = bearerOf(req)
    const user = auth.verifyWebSession(session)
    if (url.pathname === LINEWEB_PATH && req.method === 'GET') {
      sendJson(res, 200, {
        enabled: lineWeb !== undefined,
        linked: user !== undefined && lineWeb?.isLinked(user.id) === true,
      })
      return
    }
    if (lineWeb === undefined) {
      sendJson(res, 404, { error: 'E_NOT_FOUND' })
      return
    }

    const key = lineWeb.browserKey(req.headers.cookie)
    if (url.pathname === LINEWEB_PATH + '/callback' && req.method === 'GET') {
      const result = await lineWeb.callback(key, url.searchParams)
      let target = '#/login?lineweb=failed'
      if (result !== undefined) {
        res.setHeader('Set-Cookie', result.cookie)
        const action = result.action
        target = action.kind === 'bind' ? '#/account?lineweb=complete' : '#/login?lineweb=complete'
        if (action.kind === 'login' && action.deviceCode !== undefined) {
          target = '#/device?lineweb=complete&code=' + encodeURIComponent(action.deviceCode)
        }
      }
      res.writeHead(303, { Location: publicUrl.webUrl(target) })
      res.end()
      return
    }
    if (req.method !== 'POST' || req.headers.origin !== lineWeb.origin) {
      sendJson(res, 403, { error: 'E_LINEWEB_ORIGIN' })
      return
    }
    if (url.pathname === LINEWEB_PATH + '/start') {
      const rateKey = sourceKeyOf(req, options.trustProxy === true)
      if (limiters.lineWebStart.exceeded(rateKey)) {
        sendJson(res, 429, { error: '操作过于频繁，请稍后重试' })
        return
      }
      limiters.lineWebStart.record(rateKey)
      const body = await readJsonBody(req)
      let action: LineWebAction = { kind: 'login' }
      if (body['kind'] === 'bind') {
        if (user === undefined) {
          sendJson(res, 401, { error: '请先登录 Center' })
          return
        }
        if (limiters.login.exceeded(rateKey)) {
          sendJson(res, 429, { error: '密码验证过于频繁，请稍后重试' })
          return
        }
        const hash = user.passHash
        const salt = user.passSalt
        const verified = await auth
          .verifyPassword(user.username, String(body['password'] ?? ''))
          .catch(() => undefined)
        if (verified?.id !== user.id || user.passHash !== hash || user.passSalt !== salt) {
          limiters.login.record(rateKey)
          sendJson(res, 401, { error: 'Center 密码不正确，请重试' })
          return
        }
        action = {
          kind: 'bind',
          userId: user.id,
          sessionHash: hashToken(session),
          passwordHash: hash,
          passwordSalt: salt,
        }
      } else if (body['kind'] === 'login') {
        const code = body['deviceCode']
        if (typeof code === 'string' && /^[A-Z0-9]{4}-[A-Z0-9]{4}$/i.test(code))
          action.deviceCode = code
      } else {
        sendJson(res, 400, { error: 'E_INVALID_ARGUMENT' })
        return
      }
      try {
        const start = await lineWeb.start(key, action)
        res.setHeader('Set-Cookie', start.cookie)
        sendJson(res, 200, { url: start.url })
      } catch {
        logger?.warn('LineWeb 统一登录暂不可用')
        sendJson(res, 502, { error: '暂时无法连接 LineWeb，请稍后重试' })
      }
      return
    }
    if (url.pathname === LINEWEB_PATH + '/bind' && req.method === 'POST') {
      const pending = lineWeb.inspect(key)
      if (pending?.identity === undefined || pending.action.kind !== 'login') {
        res.setHeader('Set-Cookie', lineWeb.cookie())
        sendJson(res, 403, {
          error: 'E_LINEWEB_TRANSACTION',
          message: 'LineWeb 授权已失效，请重新发起登录',
        })
        return
      }
      const rateKey = sourceKeyOf(req, options.trustProxy === true)
      if (limiters.login.exceeded(rateKey)) {
        sendJson(res, 429, { error: '密码验证过于频繁，请稍后重试' })
        return
      }
      const body = await readJsonBody(req)
      const username = String(body['username'] ?? '').trim()
      const verified = await auth
        .verifyPassword(username, String(body['password'] ?? ''))
        .catch(() => undefined)
      if (verified === undefined) {
        limiters.login.record(rateKey)
        logger?.warn('LineWeb 快捷绑定失败（账号或密码不正确）', { source: rateKey })
        sendJson(res, 401, {
          error: 'E_LINEWEB_BAD_CREDENTIALS',
          message: 'Center 账号或密码不正确，请重试',
        })
        return
      }

      const claimed = lineWeb.consume(key)
      res.setHeader('Set-Cookie', lineWeb.cookie())
      if (
        claimed?.identity === undefined ||
        claimed.action.kind !== 'login' ||
        claimed.identity.issuer !== pending.identity.issuer ||
        claimed.identity.subject !== pending.identity.subject
      ) {
        sendJson(res, 403, {
          error: 'E_LINEWEB_TRANSACTION',
          message: 'LineWeb 绑定已失效，请重新发起登录',
        })
        return
      }
      const current = auth.getUser(verified.id)
      if (
        current === undefined ||
        current.passHash !== verified.passHash ||
        current.passSalt !== verified.passSalt
      ) {
        sendJson(res, 403, {
          error: 'E_LINEWEB_TRANSACTION',
          message: 'Center 账号已变更，请重新发起登录',
        })
        return
      }
      const outcome = await lineWeb
        .bindVerified(claimed.identity, current.id)
        .catch(() => 'unavailable')
      if (outcome === 'conflict') {
        sendJson(res, 409, {
          error: 'E_LINEWEB_CONFLICT',
          message: '此 LineWeb 身份或 Center 账号已关联其他账号，请登录后在「账号」页查看',
        })
      } else if (outcome === 'expired') {
        sendJson(res, 403, {
          error: 'E_LINEWEB_TRANSACTION',
          message: 'Center 账号已变更，请重新发起登录',
        })
      } else if (outcome === 'unavailable') {
        sendJson(res, 500, {
          error: 'E_LINEWEB_UNAVAILABLE',
          message: '账号绑定保存失败，请稍后重试',
        })
      } else {
        auth.dropWebSession(session)
        sendJson(res, 200, {
          token: auth.createWebSession(current.id),
          user: { id: current.id, username: current.username, role: current.role },
        })
      }
      return
    }

    if (url.pathname !== LINEWEB_PATH + '/complete') {
      sendJson(res, 404, { error: 'E_NOT_FOUND' })
      return
    }

    const result = lineWeb.inspect(key)
    if (result?.identity === undefined) {
      lineWeb.consume(key)
      res.setHeader('Set-Cookie', lineWeb.cookie())
      sendJson(res, 403, { error: 'LineWeb 授权未完成，请重新发起' })
      return
    }
    const action = result.action
    if (action.kind === 'bind') {
      const consumed = lineWeb.consume(key)
      res.setHeader('Set-Cookie', lineWeb.cookie())
      if (consumed?.identity === undefined) {
        sendJson(res, 403, { error: 'LineWeb 授权未完成，请重新发起' })
        return
      }
      if (action.sessionHash !== hashToken(session)) {
        sendJson(res, 403, { error: 'Center 登录已变更，请重新发起绑定' })
        return
      }
      const outcome = await lineWeb
        .bind(consumed.identity, action, session)
        .catch(() => 'unavailable')
      if (outcome === 'conflict') {
        sendJson(res, 409, { error: '此 LineWeb 身份或 Center 账号已关联其他账号' })
      } else if (outcome === 'expired') {
        sendJson(res, 403, { error: 'Center 登录已变更，请重新发起绑定' })
      } else if (outcome === 'unavailable') {
        sendJson(res, 500, { error: '账号绑定保存失败，请稍后重试' })
      } else {
        sendJson(res, 200, { linked: true })
      }
      return
    }
    const linked = lineWeb.userFor(result.identity)
    if (linked === undefined) {
      // Keep the verified OIDC result so this login page can complete quick binding.
      sendJson(res, 403, {
        error: 'E_LINEWEB_UNBOUND',
        message: '此 LineWeb 账号尚未绑定 Center 账号，请输入原 Center 账号和密码完成绑定',
      })
      return
    }
    lineWeb.consume(key)
    res.setHeader('Set-Cookie', lineWeb.cookie())
    auth.dropWebSession(session)
    sendJson(res, 200, {
      token: auth.createWebSession(linked.id),
      user: { id: linked.id, username: linked.username, role: linked.role },
    })
  }

  async function dispatch(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const path = url.pathname

    if (path === LINEWEB_PATH || path.startsWith(LINEWEB_PATH + '/')) {
      await handleLineWeb(req, res, url)
      return
    }

    if (path === '/api/auth/login' && req.method === 'POST') {
      const rateKey = sourceKeyOf(req, options.trustProxy === true)
      if (limiters.login.exceeded(rateKey)) {
        logger?.warn('登录请求超限，已拒绝', { source: rateKey, path })
        sendJson(res, 429, { error: RATE_LIMITED_ERROR })
        return
      }
      const body = await readJsonBody(req)
      const user = await auth
        .verifyPassword(String(body['username'] ?? ''), String(body['password'] ?? ''))
        .catch(() => undefined)
      if (user === undefined) {
        limiters.login.record(rateKey)
        logger?.warn('网页登录失败（用户名或密码不正确）', { source: rateKey })
        sendJson(res, 401, { error: '用户名或密码不正确' })
        return
      }
      // 持久会话（docs/12 §15.1，鸿蒙 App）：additive 扩展，不带 persistent = 行为不变
      if (body['persistent'] === true) {
        const session = await auth.createPersistentSession(user.id, {
          label: typeof body['deviceName'] === 'string' ? body['deviceName'] : '',
          clientKind: body['client'] === 'harmony' ? 'harmony' : 'web',
        })
        sendJson(res, 200, {
          token: session.token,
          user: { id: user.id, username: user.username, role: user.role },
          expiresAt: session.expiresAt,
          persistent: true,
        })
        return
      }
      sendJson(res, 200, {
        token: auth.createWebSession(user.id),
        user: { id: user.id, username: user.username, role: user.role },
      })
      return
    }

    // 自助注册（docs/12 §4.2）：创建 role:'user' 账户并直接登录（返回与 login 相同形状）。
    // 服务器 config.json 的 allowRegistration = false 时整条 403 关闭。
    if (path === '/api/auth/register' && req.method === 'POST') {
      if (!allowRegistration) {
        sendJson(res, 403, { error: 'E_REGISTRATION_DISABLED' })
        return
      }
      // 注册成功与失败都记账（防批量建号）；建号本身要跑一次 scrypt，更该挡住洪水
      const rateKey = sourceKeyOf(req, options.trustProxy === true)
      if (limiters.register.exceeded(rateKey)) {
        sendJson(res, 429, { error: RATE_LIMITED_ERROR })
        return
      }
      limiters.register.record(rateKey)
      const body = await readJsonBody(req)
      try {
        const user = await auth.registerUser(
          String(body['username'] ?? ''),
          String(body['password'] ?? ''),
        )
        // 注册即登录同样支持持久会话（docs/12 §15.1；App 可在注册页直接勾选）
        if (body['persistent'] === true) {
          const session = await auth.createPersistentSession(user.id, {
            label: typeof body['deviceName'] === 'string' ? body['deviceName'] : '',
            clientKind: body['client'] === 'harmony' ? 'harmony' : 'web',
          })
          sendJson(res, 200, {
            token: session.token,
            user: { id: user.id, username: user.username, role: user.role },
            expiresAt: session.expiresAt,
            persistent: true,
          })
          return
        }
        sendJson(res, 200, {
          token: auth.createWebSession(user.id),
          user: { id: user.id, username: user.username, role: user.role },
        })
      } catch (error) {
        sendAuthError(res, error)
      }
      return
    }

    // 客户端账号登录（docs/12 §3，v0.2.1）：密码换客户端令牌（归属该用户、创建即绑定
    // clientId）。与 /api/auth/login 一样是登录入口本身，放在鉴权段之前。
    if (path === '/api/client/login' && req.method === 'POST') {
      // 与 /api/auth/login 共用 login 限速（同一个密码校验面，共用额度才挡得住穷举）
      const rateKey = sourceKeyOf(req, options.trustProxy === true)
      if (limiters.login.exceeded(rateKey)) {
        logger?.warn('客户端登录请求超限，已拒绝', { source: rateKey, path })
        sendJson(res, 429, { error: RATE_LIMITED_ERROR })
        return
      }
      const body = await readJsonBody(req)
      const username = String(body['username'] ?? '').trim()
      const password = String(body['password'] ?? '')
      const clientIdRaw = body['clientId']
      const clientId = typeof clientIdRaw === 'string' ? clientIdRaw.trim() : ''
      if (
        username === '' ||
        password === '' ||
        clientId === '' ||
        clientId.length > HELLO_STRING_MAX
      ) {
        sendJson(res, 400, { error: 'E_INVALID_ARGUMENT' })
        return
      }
      const user = await auth.verifyPassword(username, password).catch(() => undefined)
      if (user === undefined) {
        limiters.login.record(rateKey)
        logger?.warn('客户端账号登录失败（用户名或密码不正确）', { source: rateKey })
        sendJson(res, 401, { error: '用户名或密码不正确' })
        return
      }
      // clientId 已绑定到**其他**账号的有效令牌 → 拒绝抢注（否则 mint 会吊销对方
      // 的有效令牌，等于用一次登录把别人的机器踢下线）。
      const activeOwner = auth.activeOwnerOfClient(clientId)
      if (activeOwner !== undefined && activeOwner !== user.id) {
        sendJson(res, 409, { error: 'E_CLIENT_BOUND' })
        return
      }
      const { token } = await auth.mintClientToken(user.id, clientId, '账号登录')
      logger?.info('客户端账号登录成功', { username: user.username, clientId })
      sendJson(res, 200, {
        token,
        clientId,
        user: { id: user.id, username: user.username },
      })
      return
    }

    // 公开客户端更新源（docs/09 §10）：官网读取当前版本元数据，客户端读取 latest.yml / 资产。
    if (path === '/api/updates/current' && req.method === 'GET') {
      res.setHeader('Cache-Control', 'no-cache')
      sendJson(res, 200, { current: releases.current() ?? null })
      return
    }
    if (path === '/api/updates/latest.yml' && (req.method === 'GET' || req.method === 'HEAD')) {
      const file = releases.assetPath('latest.yml')
      if (file === undefined) {
        sendJson(res, 404, { error: 'E_NOT_FOUND' })
        return
      }
      await serveReleaseAsset(req, res, file, false)
      return
    }
    const updateAsset = /^\/api\/updates\/([^/]+)$/.exec(path)
    if (updateAsset && (req.method === 'GET' || req.method === 'HEAD')) {
      const file = releases.assetPath(decodeURIComponent(updateAsset[1] as string))
      if (file === undefined) {
        sendJson(res, 404, { error: 'E_NOT_FOUND' })
        return
      }
      await serveReleaseAsset(req, res, file, true)
      return
    }

    // ── 插件市场（docs/14 §4）：公开浏览 / 下载，放在登录门禁之前 ──
    if (path === '/api/plugins' && req.method === 'GET') {
      const limitRaw = Number(url.searchParams.get('limit') ?? '20')
      const pageRaw = Number(url.searchParams.get('page') ?? '1')
      const sort = url.searchParams.get('sort') === 'downloads' ? 'downloads' : 'updated'
      res.setHeader('Cache-Control', 'no-cache')
      sendJson(
        res,
        200,
        plugins.list({
          q: url.searchParams.get('q') ?? '',
          ...(Number.isFinite(limitRaw) ? { limit: limitRaw } : {}),
          ...(Number.isFinite(pageRaw) ? { page: pageRaw } : {}),
          sort,
        }),
      )
      return
    }
    const pluginDetail = /^\/api\/plugins\/([^/]+)$/.exec(path)
    if (pluginDetail && req.method === 'GET') {
      const id = safeDecode(pluginDetail[1] as string)
      const entry = id === undefined ? undefined : plugins.get(id)
      if (entry === undefined) {
        sendJson(res, 404, { error: 'E_NOT_FOUND' })
        return
      }
      sendJson(res, 200, { entry })
      return
    }
    const pluginDownload = /^\/api\/plugins\/([^/]+)\/download$/.exec(path)
    if (pluginDownload && (req.method === 'GET' || req.method === 'HEAD')) {
      const id = safeDecode(pluginDownload[1] as string)
      const version = url.searchParams.get('version') ?? ''
      const asset = id === undefined ? undefined : plugins.assetOf(id, version)
      if (id === undefined || asset === undefined) {
        sendJson(res, 404, { error: 'E_NOT_FOUND' })
        return
      }
      await servePluginAsset(req, res, asset.path, asset.fileName, asset.sha256)
      void plugins.recordDownload(id)
      return
    }
    const pluginIcon = /^\/api\/plugins\/([^/]+)\/icon$/.exec(path)
    if (pluginIcon && (req.method === 'GET' || req.method === 'HEAD')) {
      const id = safeDecode(pluginIcon[1] as string)
      const file = id === undefined ? undefined : plugins.iconPathOf(id)
      if (file === undefined) {
        sendJson(res, 404, { error: 'E_NOT_FOUND' })
        return
      }
      await serveStaticFile(req, res, file, 'image/png', 'public, max-age=3600')
      return
    }

    /*
     * 页面型插件面板的资源（docs/12 §6.5）：从**市场包**里按路径取文件公开托管 ——
     * 桌面端按 `aurora-plugin://` 读本地文件，网页端拿不到那条协议，只能由 Center 吐。
     * 包本身是公开可下载的（`/api/plugins/:id/download`），因此这里也不鉴权；
     * 但 HTML 必须注入 postMessage 桥 + CSP，并在 opaque-origin iframe 里跑。
     *
     * ⚠️ **必须放在静态托管之前**：`/p/...` 不是 `/api/`，落到下面的 SPA 回退会被
     * `index.html` 整个吃掉（页面型面板 = 白屏）。
     */
    const pluginPage = /^\/p\/([^/]+)\/([^/]+)\/(.+)$/.exec(path)
    if (pluginPage !== null && (req.method === 'GET' || req.method === 'HEAD')) {
      const id = safeDecode(pluginPage[1] as string)
      const version = safeDecode(pluginPage[2] as string)
      const assetPath = safeDecode(pluginPage[3] as string)
      const asset =
        id === undefined || version === undefined || assetPath === undefined
          ? undefined
          : await plugins.readAsset(id, version, assetPath)
      if (asset === undefined) {
        sendJson(res, 404, { error: 'E_NOT_FOUND' })
        return
      }
      const isHtml = asset.mime.startsWith('text/html')
      const body = isHtml
        ? Buffer.from(injectPluginPageBridge(asset.body.toString('utf8')))
        : asset.body
      const headers: Record<string, string | number> = {
        'Content-Type': asset.mime,
        'Content-Length': body.byteLength,
        'X-Content-Type-Options': 'nosniff',
        // HTML 每次都重新取：注入的桥可能随 Center 版本变，不能让浏览器缓存一年；
        // 其余资源带版本路径，可安全 immutable。
        'Cache-Control': asset.immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
      }
      if (isHtml) {
        headers['Content-Security-Policy'] = pluginPageCsp(sanitizeRequestHost(req.headers.host))
      }
      res.writeHead(200, headers)
      res.end(req.method === 'HEAD' ? undefined : body)
      return
    }

    // DashScope TTS 的短期签名音频代理不携带客户端令牌（客户端按协议只 GET 签名 URL）。
    if (path.startsWith('/api/model-gateway/tts/audio/')) {
      if (await modelGateway.handleSignedAudio(req, res, url)) return
    }

    // 官方模型目录与网关都只认客户端 Bearer 令牌；令牌绑定 clientId。
    if (path === '/api/client/model-services/catalog' && req.method === 'GET') {
      const pair = auth.verifyBoundClientToken(bearerOf(req))
      if (pair === undefined) {
        sendJson(res, 401, { error: 'E_UNAUTHORIZED' })
        return
      }
      sendJson(res, 200, modelServices.catalog())
      return
    }
    if (path.startsWith('/api/model-gateway/')) {
      const pair = auth.verifyBoundClientToken(bearerOf(req))
      if (pair === undefined) {
        sendJson(res, 401, { error: 'E_UNAUTHORIZED' })
        return
      }
      const user = auth.getUser(pair.userId)
      await modelGateway.handle(req, res, url, {
        userId: pair.userId,
        username: user?.username ?? '',
        clientId: pair.clientId,
      })
      return
    }

    if (path === '/api/ingest/files' && req.method === 'POST') {
      await handleIngest(req, res, url)
      return
    }

    // 客户端令牌可用的下载路由（本轮 docs/12 §5）：`file.send` 命令里客户端用它把文件拉回本机。
    // **必须放在 web-session 门禁之前** —— 下面那条 `/api/files/:fileId` 只认网页会话，
    // 客户端令牌拿不到；两条路由的鉴权口径不可互换。
    const clientFileDownload = /^\/api\/client\/files\/([^/]+)$/.exec(path)
    if (clientFileDownload && req.method === 'GET') {
      await serveFileToClient(req, res, clientFileDownload[1] as string)
      return
    }

    // 设备授权登录（docs/12 §4.3）：start / poll 是客户端入口（无需登录），
    // authorize 需网页会话（用户在网页上确认），放在鉴权段之后。
    if (path === '/api/client/device/start' && req.method === 'POST') {
      // 无需登录的挑战创建：限速防刷表（表本身另有上限与清扫，见 device.ts）
      const rateKey = sourceKeyOf(req, options.trustProxy === true)
      if (limiters.deviceStart.exceeded(rateKey)) {
        sendJson(res, 429, { error: RATE_LIMITED_ERROR })
        return
      }
      limiters.deviceStart.record(rateKey)
      const body = await readJsonBody(req)
      const clientId = typeof body['clientId'] === 'string' ? body['clientId'].trim() : ''
      if (clientId === '' || clientId.length > HELLO_STRING_MAX) {
        sendJson(res, 400, { error: 'E_INVALID_ARGUMENT' })
        return
      }
      const challenge = device.start(clientId, (userCode) => verifyUrlOf(req, userCode, publicUrl))
      sendJson(res, 200, challenge)
      return
    }
    if (path === '/api/client/device/poll' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const deviceCode = typeof body['deviceCode'] === 'string' ? body['deviceCode'] : ''
      const clientId = typeof body['clientId'] === 'string' ? body['clientId'].trim() : ''
      if (deviceCode === '' || clientId === '') {
        sendJson(res, 400, { error: 'E_INVALID_ARGUMENT' })
        return
      }
      sendJson(res, 200, device.poll(deviceCode, clientId))
      return
    }
    // 网页确认页只拿到展示码（userCode），authorize 端点认的是 deviceCode —— 这里做一次
    // 无需登录的查询（docs/12 §4.3）。不存在的 code 回 404 且不带任何细节（防枚举）。
    if (path === '/api/client/device/info' && req.method === 'GET') {
      const code = url.searchParams.get('code') ?? ''
      const info = device.findByUserCode(code)
      if (info === undefined) {
        sendJson(res, 404, { error: 'E_NOT_FOUND' })
        return
      }
      sendJson(res, 200, { deviceCode: info.deviceCode, expiresAt: info.expiresAt })
      return
    }

    // 静态资源（SPA）在鉴权之前：登录页本身就住在 `/`，越过 /api 的 GET 一律回静态
    if (options.webDir !== undefined && req.method === 'GET' && !path.startsWith('/api/')) {
      await serveStatic(res, path, options.webDir)
      return
    }

    // 其余 REST 都要登录（Bearer 头或 ?token=，后者服务于 <a> 直接下载）
    const user = auth.verifyWebSession(bearerOf(req) || url.searchParams.get('token') || '')
    if (user === undefined) {
      sendJson(res, 401, { error: 'E_UNAUTHORIZED' })
      return
    }

    if (path === '/api/me' && req.method === 'GET') {
      sendJson(res, 200, { id: user.id, username: user.username, role: user.role })
      return
    }

    // ── 鸿蒙遥控台接入（docs/12 §15）：持久会话 / 推送 / 待办快照 / 快捷批复 ──

    // 持久会话轮换（§15.1）：旧令牌立即失效、TTL 重置；临时会话回 400
    if (path === '/api/auth/refresh' && req.method === 'POST') {
      const rateKey = sourceKeyOf(req, options.trustProxy === true)
      if (limiters.refresh.exceeded(rateKey)) {
        sendJson(res, 429, { error: RATE_LIMITED_ERROR })
        return
      }
      limiters.refresh.record(rateKey)
      const rawToken = bearerOf(req) || url.searchParams.get('token') || ''
      const refreshed = await auth.refreshPersistentSession(rawToken)
      if (refreshed === undefined) {
        sendJson(res, 400, { error: 'E_NOT_PERSISTENT' })
        return
      }
      sendJson(res, 200, {
        token: refreshed.token,
        user: { id: user.id, username: user.username, role: user.role },
        expiresAt: refreshed.expiresAt,
        persistent: true,
      })
      return
    }

    // 登出（§15.1）：服务端删会话 + 级联清该会话的推送登记（网页端原先只清 localStorage）
    if (path === '/api/auth/logout' && req.method === 'POST') {
      const rawToken = bearerOf(req) || url.searchParams.get('token') || ''
      auth.dropWebSession(rawToken)
      const sessionId = await auth.dropPersistentSessionByToken(rawToken)
      if (sessionId !== undefined) await push.unregisterSession(sessionId)
      sendJson(res, 200, { ok: true })
      return
    }

    // 推送登记（§15.2）：按 (userId, token) upsert；绑定当前会话 id 供登出级联
    if (path === '/api/push/register' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const rawToken = bearerOf(req) || url.searchParams.get('token') || ''
      const sessionId = auth.persistentSessionOf(rawToken)?.id ?? ''
      try {
        const registered = await push.register(user.id, sessionId, {
          platform: body['platform'] === 'harmony' ? 'harmony' : ('' as 'harmony'),
          token: typeof body['token'] === 'string' ? body['token'] : '',
          ...(typeof body['deviceName'] === 'string' ? { deviceName: body['deviceName'] } : {}),
          ...(typeof body['appVersion'] === 'string' ? { appVersion: body['appVersion'] } : {}),
        })
        sendJson(res, 200, { ok: true, id: registered.id })
      } catch (error) {
        sendPushError(res, error)
      }
      return
    }
    if (path === '/api/push/unregister' && req.method === 'POST') {
      const body = await readJsonBody(req)
      await push.unregister(user.id, typeof body['token'] === 'string' ? body['token'] : '')
      sendJson(res, 200, { ok: true })
      return
    }

    // 通知偏好（§15.2）
    if (path === '/api/me/notification-prefs' && req.method === 'GET') {
      sendJson(res, 200, push.prefsOf(user.id))
      return
    }
    if (path === '/api/me/notification-prefs' && req.method === 'PUT') {
      const body = await readJsonBody(req)
      try {
        const prefs = await push.setPrefs(user.id, {
          ...(body['confirm'] === undefined ? {} : { confirm: body['confirm'] as boolean }),
          ...(body['ask'] === undefined ? {} : { ask: body['ask'] as boolean }),
          ...(body['file'] === undefined ? {} : { file: body['file'] as boolean }),
          ...(body['sessionDone'] === undefined
            ? {}
            : { sessionDone: body['sessionDone'] as boolean }),
        })
        sendJson(res, 200, prefs)
      } catch (error) {
        sendPushError(res, error)
      }
      return
    }

    // 待办快照（§15.4）：App 冷启动对账；网页端「确认卡不回放」行为不变
    if (path === '/api/pending' && req.method === 'GET') {
      const clientId = url.searchParams.get('clientId') ?? undefined
      const result = hub.pendingSnapshot(user, clientId)
      if (!result.ok) {
        sendJson(res, result.error === 'E_CLIENT_NOT_FOUND' ? 404 : 403, { error: result.error })
        return
      }
      sendJson(res, 200, result.snapshot)
      return
    }

    // REST 快捷批复（§15.5）：通知栏动作直达，与 WS 同授权 / 同转发 / 先到先得
    if (path === '/api/confirm/resolve' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const clientId = typeof body['clientId'] === 'string' ? body['clientId'] : ''
      const confirmId = typeof body['confirmId'] === 'string' ? body['confirmId'] : ''
      if (clientId === '' || confirmId === '') {
        sendJson(res, 400, { error: 'E_INVALID_ARGUMENT' })
        return
      }
      const result = await hub.runRestCommand(user, {
        type: 'confirm.resolve',
        requestId: `rest-${randomBytes(6).toString('hex')}`,
        clientId,
        confirmId,
        approved: body['approved'] === true,
      })
      sendRestResult(res, result)
      return
    }
    if (path === '/api/ask/resolve' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const clientId = typeof body['clientId'] === 'string' ? body['clientId'] : ''
      const sessionId = typeof body['sessionId'] === 'string' ? body['sessionId'] : ''
      const requestId = typeof body['requestId'] === 'string' ? body['requestId'] : ''
      if (clientId === '' || requestId === '') {
        sendJson(res, 400, { error: 'E_INVALID_ARGUMENT' })
        return
      }
      const answersRaw = body['answers']
      const answers =
        Array.isArray(answersRaw) && answersRaw.every((item) => typeof item === 'string')
          ? (answersRaw as string[])
          : []
      const matrixRaw = body['answersByQuestion']
      const answersByQuestion =
        Array.isArray(matrixRaw) &&
        matrixRaw.every(
          (group) => Array.isArray(group) && group.every((item) => typeof item === 'string'),
        )
          ? (matrixRaw as string[][])
          : undefined
      const result = await hub.runRestCommand(user, {
        type: 'ask.resolve',
        requestId,
        clientId,
        sessionId,
        answers,
        ...(answersByQuestion === undefined ? {} : { answersByQuestion }),
        ...(body['skipped'] === true ? { skipped: true } : {}),
      })
      // 客户端已结算（先到先得）→ 409，通知栏动作据此提示「已失效」
      if (
        result.type === 'result' &&
        result.ok &&
        (result.data as { settled?: unknown } | undefined)?.settled === false
      ) {
        sendJson(res, 409, { error: 'E_ALREADY_SETTLED' })
        return
      }
      sendRestResult(res, result)
      return
    }

    if (path === '/api/clients' && req.method === 'GET') {
      sendJson(res, 200, { clients: hub.buildClientInfos(user) })
      return
    }
    if (path === '/api/usage' && req.method === 'GET') {
      const requestedUser = url.searchParams.get('userId') ?? ''
      const query = {
        ...(url.searchParams.get('from') === null
          ? {}
          : { from: url.searchParams.get('from') as string }),
        ...(url.searchParams.get('to') === null
          ? {}
          : { to: url.searchParams.get('to') as string }),
        ...(user.role === 'admin'
          ? requestedUser === ''
            ? {}
            : { userId: requestedUser }
          : { userId: user.id }),
        ...(url.searchParams.get('clientId') === null
          ? {}
          : { clientId: url.searchParams.get('clientId') as string }),
        ...(url.searchParams.get('model') === null
          ? {}
          : { model: url.searchParams.get('model') as string }),
        ...(url.searchParams.get('limit') === null
          ? {}
          : { limit: Number(url.searchParams.get('limit')) || 100 }),
        // 明细分页起点：非法值（NaN / 负数）在 UsageStore 里夹到 0
        ...(url.searchParams.get('offset') === null
          ? {}
          : { offset: Number(url.searchParams.get('offset')) || 0 }),
      }
      sendJson(res, 200, await usage.query(query))
      return
    }

    // 设备授权确认（网页会话）：approve=false 置 denied；approve=true 先做属主护栏
    // （clientId 已绑定其他账号的有效令牌 → 409 并把挑战置 denied），再颁发令牌。
    if (path === '/api/client/device/authorize' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const deviceCode = typeof body['deviceCode'] === 'string' ? body['deviceCode'] : ''
      const approve = body['approve'] !== false
      const info = device.peek(deviceCode)
      if (info === undefined) {
        sendJson(res, 404, { error: 'E_NOT_FOUND' })
        return
      }
      if (approve) {
        const owner = auth.activeOwnerOfClient(info.clientId)
        if (owner !== undefined && owner !== user.id) {
          device.resolve(deviceCode, false, () => ({ token: '', username: '' }))
          sendJson(res, 409, { error: 'E_CLIENT_BOUND' })
          return
        }
        const minted = await auth.mintClientToken(user.id, info.clientId, '设备授权登录')
        device.resolve(deviceCode, true, () => ({
          token: minted.token,
          username: user.username,
        }))
        sendJson(res, 200, { ok: true, clientId: info.clientId })
        return
      }
      const resolved = device.resolve(deviceCode, false, () => ({ token: '', username: '' }))
      if (!resolved) {
        sendJson(res, 404, { error: 'E_NOT_FOUND' })
        return
      }
      sendJson(res, 200, { ok: true, clientId: info.clientId })
      return
    }

    // 文件互传 REST API（docs/12 §1 / §15.8）：网页与鸿蒙 App 共用同一套。
    // 中转上传与旧 /api/uploads 同语义，仅上限按账号角色判定；旧入口保留兼容。
    if (path === '/api/transfer/limits' && req.method === 'GET') {
      sendJson(res, 200, {
        role: user.role,
        relayMaxBytes: relayLimitFor(user.role),
        lanMaxBytes: CENTER_TRANSFER_LAN_MAX_BYTES,
      })
      return
    }
    if (path === '/api/transfer/prepare' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const clientId = typeof body['clientId'] === 'string' ? body['clientId'] : ''
      const name = typeof body['name'] === 'string' ? body['name'] : ''
      const size = typeof body['size'] === 'number' ? body['size'] : Number.NaN
      const mode = body['mode'] === 'lan' ? 'lan' : body['mode'] === 'relay' ? 'relay' : ''
      if (
        clientId === '' ||
        name === '' ||
        name.length > 255 ||
        !Number.isSafeInteger(size) ||
        size < 0 ||
        mode === ''
      ) {
        sendJson(res, 400, { error: 'E_INVALID_ARGUMENT' })
        return
      }
      const target = clients.get(clientId)
      if (target === undefined) {
        sendJson(res, 404, { error: 'E_CLIENT_NOT_FOUND' })
        return
      }
      if (user.role !== 'admin' && target.ownerUserId !== user.id) {
        sendJson(res, 403, { error: 'E_FORBIDDEN' })
        return
      }
      if (!hub.isOnline(clientId)) {
        sendJson(res, 503, { error: 'E_CLIENT_OFFLINE' })
        return
      }
      if (hub.getStatus(clientId)?.center.allowFileTransfer === false) {
        sendJson(res, 409, { error: 'E_REMOTE_DISABLED' })
        return
      }
      const limit = relayLimitFor(user.role)
      if (mode === 'relay') {
        if (size > limit) {
          sendJson(res, 413, {
            error: 'E_TOO_LARGE',
            message: `文件 ${formatFileLimit(size)} 超过 Center 中转上限（${formatFileLimit(limit)}；${
              user.role === 'admin' ? '管理员' : '普通用户'
            }）`,
            limitBytes: limit,
            role: user.role,
          })
          return
        }
        sendJson(res, 200, {
          mode: 'relay',
          maxBytes: limit,
          uploadUrl: publicUrl.url(`/api/transfer/upload?clientId=${encodeURIComponent(clientId)}`),
        })
        return
      }
      const originHeader = req.headers['origin']
      const origin =
        typeof body['origin'] === 'string' && body['origin'] !== ''
          ? body['origin']
          : typeof originHeader === 'string'
            ? originHeader
            : ''
      if (!isHttpOrigin(origin)) {
        sendJson(res, 400, { error: 'E_ORIGIN_REQUIRED' })
        return
      }
      const result = await hub.runRestCommand(user, {
        type: 'file.prepare',
        requestId: `rest-transfer-${randomBytes(6).toString('hex')}`,
        clientId,
        name,
        size,
        origin,
      })
      if (result.type !== 'result' || !result.ok) {
        sendTransferError(res, result)
        return
      }
      const payload = result.data as { urls?: unknown; token?: unknown } | undefined
      const urls = payload?.urls
      if (!Array.isArray(urls) || typeof payload?.token !== 'string') {
        sendJson(res, 502, { error: 'E_INTERNAL' })
        return
      }
      sendJson(res, 200, {
        mode: 'lan',
        urls: urls.filter((item): item is string => typeof item === 'string'),
        token: payload.token,
        maxBytes: CENTER_TRANSFER_LAN_MAX_BYTES,
      })
      return
    }
    if (path === '/api/transfer/upload' && req.method === 'POST') {
      await handleWebUpload(req, res, url, user)
      return
    }
    if (path === '/api/transfer/send' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const clientId = typeof body['clientId'] === 'string' ? body['clientId'] : ''
      const fileId = typeof body['fileId'] === 'string' ? body['fileId'] : ''
      if (clientId === '' || fileId === '') {
        sendJson(res, 400, { error: 'E_INVALID_ARGUMENT' })
        return
      }
      // file.send 的客户端落盘可达 1 GB：REST 通道放宽到 30.5 分钟（与 WS 同口径）。
      const result = await hub.runRestCommand(
        user,
        {
          type: 'file.send',
          requestId: `rest-transfer-${randomBytes(6).toString('hex')}`,
          clientId,
          fileId,
        },
        30 * 60_000 + 30_000,
      )
      sendTransferResult(res, result)
      return
    }
    const transferDownload = /^\/api\/transfer\/download\/([^/]+)$/.exec(path)
    if (transferDownload && req.method === 'GET') {
      await serveFile(res, transferDownload[1] as string, user)
      return
    }

    // 旧入口（兼容保留）：网页上传给指定客户端。语义与 /api/transfer/upload 相同。
    if (path === '/api/uploads' && req.method === 'POST') {
      await handleWebUpload(req, res, url, user)
      return
    }

    // 文件列表（属主看自己名下客户端上传的，管理员看全部），按上传时间倒序
    if (path === '/api/files' && req.method === 'GET') {
      const entries = files
        .list()
        .filter((record) => {
          if (user.role === 'admin') return true
          return clients.get(record.clientId)?.ownerUserId === user.id
        })
        .sort((a, b) => b.at.localeCompare(a.at))
        .map(toFileEntryInfo)
      sendJson(res, 200, { files: entries })
      return
    }
    const fileDownload = /^\/api\/files\/([^/]+)$/.exec(path)
    if (fileDownload && req.method === 'GET') {
      await serveFile(res, fileDownload[1] as string, user)
      return
    }
    if (fileDownload && req.method === 'DELETE') {
      const record = files.get(fileDownload[1] as string)
      if (record === undefined) {
        sendJson(res, 404, { error: 'E_NOT_FOUND' })
        return
      }
      const client = clients.get(record.clientId)
      if (user.role !== 'admin' && client?.ownerUserId !== user.id) {
        sendJson(res, 403, { error: 'E_FORBIDDEN' })
        return
      }
      await files.remove(record.fileId)
      sendJson(res, 200, { ok: true })
      return
    }

    // ── 管理员 ──
    if (user.role !== 'admin') {
      sendJson(res, 403, { error: 'E_FORBIDDEN' })
      return
    }
    // 插件市场管理（docs/14 §4）：上传先 staging、再显式 publish；同版本不可覆盖
    if (path === '/api/admin/plugins' && req.method === 'GET') {
      sendJson(res, 200, plugins.list({ page: 1, limit: 50, sort: 'updated' }))
      return
    }
    if (path === '/api/admin/plugins/upload' && req.method === 'POST') {
      try {
        const body = await readRawBody(req, MAX_PLUGIN_UPLOAD_BYTES)
        const staged = await plugins.stage(body)
        sendJson(res, 200, {
          token: staged.token,
          plugin: {
            id: staged.inspection.manifest.id,
            name: staged.inspection.manifest.name,
            version: staged.inspection.manifest.version,
            permissions: staged.inspection.manifest.permissions,
            sha256: staged.inspection.sha256,
            size: staged.inspection.size,
          },
        })
      } catch (error) {
        sendJson(res, 400, { error: error instanceof Error ? error.message : 'E_INVALID_ARGUMENT' })
      }
      return
    }
    if (path === '/api/admin/plugins/publish' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req)
        const token = typeof body['token'] === 'string' ? body['token'] : ''
        const changelog = typeof body['changelog'] === 'string' ? body['changelog'] : undefined
        if (token === '') {
          sendJson(res, 400, { error: '缺少上传 token' })
          return
        }
        sendJson(res, 200, { entry: await plugins.publish(token, changelog) })
      } catch (error) {
        sendJson(res, 400, { error: error instanceof Error ? error.message : 'E_INVALID_ARGUMENT' })
      }
      return
    }
    const adminPluginDelete = /^\/api\/admin\/plugins\/([^/]+)\/([^/]+)$/.exec(path)
    if (adminPluginDelete && req.method === 'DELETE') {
      const id = safeDecode(adminPluginDelete[1] as string)
      const version = safeDecode(adminPluginDelete[2] as string)
      const removed =
        id === undefined || version === undefined ? false : await plugins.remove(id, version)
      if (!removed) {
        sendJson(res, 404, { error: 'E_NOT_FOUND' })
        return
      }
      sendJson(res, 200, { ok: true })
      return
    }
    const adminPluginIcon = /^\/api\/admin\/plugins\/([^/]+)\/icon$/.exec(path)
    if (adminPluginIcon && req.method === 'POST') {
      const id = safeDecode(adminPluginIcon[1] as string)
      if (id === undefined) {
        sendJson(res, 400, { error: 'E_INVALID_ARGUMENT' })
        return
      }
      try {
        const body = await readRawBody(req, 256 * 1024)
        await plugins.setIcon(id, body)
        sendJson(res, 200, { ok: true })
      } catch (error) {
        sendJson(res, 400, { error: error instanceof Error ? error.message : 'E_INVALID_ARGUMENT' })
      }
      return
    }
    if (path === '/api/admin/model-services' && req.method === 'GET') {
      sendJson(res, 200, { services: modelServices.adminConfig() })
      return
    }
    const modelServiceUpdate = /^\/api\/admin\/model-services\/([^/]+)$/.exec(path)
    if (modelServiceUpdate && req.method === 'PUT') {
      const capability = normalizeOfficialCapability(modelServiceUpdate[1] as string)
      if (capability === undefined) {
        sendJson(res, 404, { error: 'E_NOT_FOUND' })
        return
      }
      try {
        const body = await readJsonBody(req)
        const saved = await modelServices.updateService(capability, body)
        sendJson(res, 200, { service: saved })
      } catch (error) {
        sendJson(res, 400, {
          error: error instanceof Error ? error.message : 'E_INVALID_ARGUMENT',
        })
      }
      return
    }
    const modelServiceFetch = /^\/api\/admin\/model-services\/([^/]+)\/models$/.exec(path)
    if (modelServiceFetch && req.method === 'POST') {
      const capability = normalizeOfficialCapability(modelServiceFetch[1] as string)
      if (capability === undefined) {
        sendJson(res, 404, { error: 'E_NOT_FOUND' })
        return
      }
      try {
        const body = await readJsonBody(req)
        sendJson(res, 200, { models: await modelServices.fetchModels(capability, body) })
      } catch (error) {
        sendJson(res, 502, {
          error: error instanceof Error ? error.message : 'E_UPSTREAM_FAILED',
        })
      }
      return
    }
    if (path === '/api/admin/releases' && req.method === 'GET') {
      sendJson(res, 200, { streamingUpload: true, current: releases.current() ?? null })
      return
    }
    if (
      req.method === 'POST' &&
      (path === '/api/admin/releases/upload' || path === '/api/admin/releases/publish')
    ) {
      if (releaseBusy) {
        res.setHeader('Connection', 'close')
        sendJson(res, 409, { error: '已有上传或发布请求正在处理' })
        return
      }
      releaseBusy = true
      try {
        if (path === '/api/admin/releases/upload') {
          const name = url.searchParams.get('name') ?? ''
          // 流式落盘：安装包（数百 MB）不再整块读进内存（docs/09 §10）。
          const size = await releases.stageStream(name, req)
          sendJson(res, 200, { ok: true, name, size })
          return
        }
        const body = await readJsonBody(req)
        const rawNotes = body['releaseNotes']
        if (rawNotes !== undefined && typeof rawNotes !== 'string') {
          throw new Error('releaseNotes 必须是字符串')
        }
        const current = await releases.publish(
          rawNotes === undefined ? {} : { releaseNotes: rawNotes },
        )
        sendJson(res, 200, { current })
      } catch (error) {
        sendJson(res, 400, {
          error: error instanceof Error ? error.message : 'E_RELEASE_INVALID',
        })
      } finally {
        releaseBusy = false
      }
      return
    }
    // 持久会话管理（docs/12 §15.1）：查看 / 吊销（级联清推送登记）
    if (path === '/api/admin/sessions' && req.method === 'GET') {
      const userId = url.searchParams.get('userId') ?? undefined
      sendJson(res, 200, { sessions: auth.listPersistentSessions(userId) })
      return
    }
    const revokeSession = /^\/api\/admin\/sessions\/([^/]+)$/.exec(path)
    if (revokeSession && req.method === 'DELETE') {
      const revoked = await auth.revokePersistentSession(revokeSession[1] as string)
      if (revoked === undefined) {
        sendJson(res, 404, { error: 'E_NOT_FOUND' })
        return
      }
      await push.unregisterSession(revoked.id)
      sendJson(res, 200, { ok: true })
      return
    }

    // 推送通道配置（docs/12 §15.6）：私钥只写不回显（keySet 标记，同官方模型 apiKeySet）
    if (path === '/api/admin/push' && req.method === 'GET') {
      sendJson(res, 200, push.adminConfig())
      return
    }
    if (path === '/api/admin/push' && req.method === 'PUT') {
      const body = await readJsonBody(req)
      try {
        const view = await push.updateConfig({
          ...(body['enabled'] === undefined ? {} : { enabled: body['enabled'] as boolean }),
          ...(typeof body['projectId'] === 'string' ? { projectId: body['projectId'] } : {}),
          ...(typeof body['keyId'] === 'string' ? { keyId: body['keyId'] } : {}),
          ...(typeof body['subAccount'] === 'string' ? { subAccount: body['subAccount'] } : {}),
          ...(typeof body['category'] === 'string' ? { category: body['category'] } : {}),
          ...(body['algorithm'] === 'RS256' || body['algorithm'] === 'PS256'
            ? { algorithm: body['algorithm'] }
            : {}),
          ...(body['testMessage'] === undefined
            ? {}
            : { testMessage: body['testMessage'] as boolean }),
          ...(body['privateKey'] === null
            ? { privateKey: null }
            : typeof body['privateKey'] === 'string'
              ? { privateKey: body['privateKey'] }
              : {}),
        })
        sendJson(res, 200, view)
      } catch (error) {
        sendPushError(res, error)
      }
      return
    }

    if (path === '/api/admin/users' && req.method === 'GET') {
      sendJson(res, 200, { users: auth.listUsers() })
      return
    }
    if (path === '/api/admin/users' && req.method === 'POST') {
      const body = await readJsonBody(req)
      try {
        const created = await auth.createUser({
          username: String(body['username'] ?? ''),
          password: String(body['password'] ?? ''),
          role: body['role'] === 'admin' ? 'admin' : 'user',
        })
        sendJson(res, 200, { id: created.id })
      } catch (error) {
        sendAuthError(res, error)
      }
      return
    }
    const resetPassword = /^\/api\/admin\/users\/([^/]+)\/reset-password$/.exec(path)
    if (resetPassword && req.method === 'POST') {
      const body = await readJsonBody(req)
      try {
        await auth.resetPassword(resetPassword[1] as string, String(body['password'] ?? ''))
        sendJson(res, 200, { ok: true })
      } catch (error) {
        sendAuthError(res, error)
      }
      return
    }
    const deleteUser = /^\/api\/admin\/users\/([^/]+)$/.exec(path)
    if (deleteUser && req.method === 'DELETE') {
      try {
        await auth.deleteUser(deleteUser[1] as string, user)
        await clients.removeByOwner(deleteUser[1] as string)
        // 级联清理持久会话与推送登记（docs/12 §15.1）
        await auth.dropPersistentSessionsByUser(deleteUser[1] as string)
        await push.unregisterUser(deleteUser[1] as string)
        sendJson(res, 200, { ok: true })
      } catch (error) {
        sendAuthError(res, error)
      }
      return
    }
    if (path === '/api/admin/clients' && req.method === 'GET') {
      sendJson(res, 200, { clients: hub.buildClientInfos(user) })
      return
    }
    const removeClient = /^\/api\/admin\/clients\/([^/]+)$/.exec(path)
    if (removeClient && req.method === 'DELETE') {
      await clients.remove(removeClient[1] as string)
      hub.removeClient(removeClient[1] as string)
      sendJson(res, 200, { ok: true })
      return
    }

    sendJson(res, 404, { error: 'E_NOT_FOUND' })
  }

  /**
   * 网页 / 鸿蒙 App 上传给指定客户端（旧 /api/uploads 与新 /api/transfer/upload 共用）。
   *
   * 目标设备必须属于该用户（管理员可跨属主）；单文件上限按账号角色收窄
   * （普通 500 MB / 管理员 1 GB），流式写入时由 FileStore 再兜底一次。
   */
  async function handleWebUpload(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    user: UserRecord,
  ): Promise<void> {
    const targetClientId = url.searchParams.get('clientId') ?? ''
    const target = clients.get(targetClientId)
    if (target === undefined) {
      sendJson(res, 404, { error: 'E_CLIENT_NOT_FOUND' })
      return
    }
    if (user.role !== 'admin' && target.ownerUserId !== user.id) {
      sendJson(res, 403, { error: 'E_FORBIDDEN' })
      return
    }
    const rawName = req.headers['x-file-name']
    let name = ''
    try {
      name = decodeURIComponent(Array.isArray(rawName) ? (rawName[0] ?? '') : (rawName ?? ''))
    } catch {
      sendJson(res, 400, { error: 'E_INVALID_ARGUMENT' })
      return
    }
    if (name.trim() === '') {
      sendJson(res, 400, { error: 'E_INVALID_ARGUMENT' })
      return
    }
    const limit = relayLimitFor(user.role)
    try {
      const record = await files.save({
        clientId: targetClientId,
        name,
        source: 'web',
        maxBytes: limit,
        content: req,
      })
      sendJson(res, 200, {
        fileId: record.fileId,
        name: record.name,
        size: record.size,
        mode: 'relay',
        maxBytes: limit,
      })
    } catch (error) {
      if (error instanceof FileTooLargeError) {
        sendJson(res, 413, {
          error: 'E_TOO_LARGE',
          message: error.message,
          limitBytes: error.limitBytes,
          role: user.role,
        })
        return
      }
      logger?.error('网页上传失败', { clientId: targetClientId, error: String(error) })
      sendJson(res, 500, { error: 'E_UPLOAD_FAILED' })
    }
  }

  /** 客户端上传（`center_send_file` 的对端）：客户端令牌 + X-Client-Id 双因子，流式落盘 */
  async function handleIngest(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const token = bearerOf(req)
    const clientIdHeader = req.headers['x-client-id']
    const clientId = Array.isArray(clientIdHeader)
      ? (clientIdHeader[0] ?? '')
      : (clientIdHeader ?? '')
    const pair = await auth.verifyClientToken(token, clientId).catch(() => undefined)
    if (pair === undefined) {
      sendJson(res, 401, { error: 'E_UNAUTHORIZED' })
      return
    }
    const rawName = req.headers['x-file-name']
    const name = decodeURIComponent(Array.isArray(rawName) ? (rawName[0] ?? '') : (rawName ?? ''))
    const note = url.searchParams.get('note') ?? undefined
    // 中转上限按客户端所属账号的角色判定（普通 500 MB / 管理员 1 GB）
    const ownerUser = auth.getUser(pair.userId)
    const limit = relayLimitFor(ownerUser?.role ?? 'user')
    try {
      const record = await files.save({
        clientId: pair.clientId,
        name,
        ...(note === undefined ? {} : { note }),
        maxBytes: limit,
        content: req,
      })
      const owner = clients.get(pair.clientId)?.ownerUserId ?? pair.userId
      hub.broadcastFileReceived(record, owner)
      sendJson(res, 200, { fileId: record.fileId, name: record.name, size: record.size })
    } catch (error) {
      if (error instanceof FileTooLargeError) {
        sendJson(res, 413, {
          error: 'E_TOO_LARGE',
          message: error.message,
          limitBytes: error.limitBytes,
          role: ownerUser?.role ?? 'user',
        })
        return
      }
      logger?.error('文件上传失败', { clientId: pair.clientId, error: String(error) })
      sendJson(res, 500, { error: 'E_UPLOAD_FAILED' })
    }
  }

  async function serveFile(res: ServerResponse, fileId: string, user: UserRecord): Promise<void> {
    const record = files.get(fileId)
    if (record === undefined) {
      sendJson(res, 404, { error: 'E_NOT_FOUND' })
      return
    }
    const client = clients.get(record.clientId)
    if (client === undefined || (user.role !== 'admin' && client.ownerUserId !== user.id)) {
      sendJson(res, 403, { error: 'E_FORBIDDEN' })
      return
    }
    const path = files.pathOf(fileId)
    if (path === undefined) {
      sendJson(res, 404, { error: 'E_NOT_FOUND' })
      return
    }
    streamFile(
      res,
      path,
      {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(record.name)}`,
      },
      { fileId },
    )
  }

  /**
   * 客户端令牌下载暂存文件（`file.send` 的对端，本轮 docs/12 §5）。
   *
   * 双因子鉴权与上传对称（`Bearer <clientToken>` + `X-Client-Id`，同 `handleIngest`）。
   * 授权两条之一即可：文件来源**就是这台客户端**（网页为它上传的，`source: 'web'`），
   * 或这台客户端与文件来源属于**同一个用户**（同一账号下的设备之间转发）。
   * 少一条判定的后果是任何客户端猜到 fileId 就能拉到别人上传的文件。
   */
  async function serveFileToClient(
    req: IncomingMessage,
    res: ServerResponse,
    fileId: string,
  ): Promise<void> {
    const token = bearerOf(req)
    const clientIdHeader = req.headers['x-client-id']
    const clientId = Array.isArray(clientIdHeader)
      ? (clientIdHeader[0] ?? '')
      : (clientIdHeader ?? '')
    const pair = await auth.verifyClientToken(token, clientId).catch(() => undefined)
    if (pair === undefined) {
      sendJson(res, 401, { error: 'E_UNAUTHORIZED' })
      return
    }
    const record = files.get(fileId)
    if (record === undefined) {
      sendJson(res, 404, { error: 'E_NOT_FOUND' })
      return
    }
    const source = clients.get(record.clientId)
    const sameUser = source !== undefined && source.ownerUserId === pair.userId
    if (record.clientId !== pair.clientId && !sameUser) {
      sendJson(res, 403, { error: 'E_FORBIDDEN' })
      return
    }
    const path = files.pathOf(fileId)
    if (path === undefined) {
      sendJson(res, 404, { error: 'E_NOT_FOUND' })
      return
    }
    streamFile(
      res,
      path,
      {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(record.name)}`,
      },
      { fileId, clientId: pair.clientId },
    )
  }

  /**
   * 流式回一个文件（P2-16）：**`open` 成功之后才写 200 头**，并挂 `error` 监听。
   *
   * 现实竞态：校验通过之后、流真正 open 之前，目标文件可能已被 15 分钟清理轮删掉
   * （24h 到期的瞬间点下载正好命中）。没有 `error` 监听时 ENOENT 是 uncaughtException
   * —— 全仓没有进程级兜底，等于**整个服务器退出**。先挂监听再写头，`headersSent`
   * 为假时回 404，已发头则 destroy 这条响应（连接报废但进程活着）。
   */
  function streamFile(
    res: ServerResponse,
    path: string,
    headers: Record<string, string>,
    label: Record<string, unknown>,
  ): void {
    const stream = createReadStream(path)
    stream.once('open', () => {
      res.writeHead(200, headers)
      stream.pipe(res)
    })
    stream.on('error', (error) => {
      logger?.warn('文件流打开失败', { ...label, error: String(error) })
      if (!res.headersSent) sendJson(res, 404, { error: 'E_NOT_FOUND' })
      else res.destroy()
    })
  }

  async function serveStatic(res: ServerResponse, path: string, webDir: string): Promise<void> {
    const relative = normalize(path === '/' ? 'index.html' : path.slice(1))
    if (relative === 'index.html') {
      await serveIndex(res, webDir)
      return
    }
    const target = relative.startsWith('..') ? undefined : join(webDir, relative)
    if (target !== undefined) {
      try {
        const stat = await fs.stat(target)
        if (stat.isFile()) {
          const type = MIME[extname(target)] ?? 'application/octet-stream'
          const immutable = target.includes(join('assets', ''))
          // 同 serveFile：stat 与流 open 之间文件可能已被替换 / 删除，error 在
          // headersSent 之前到达即 404（P2-16）
          streamFile(
            res,
            target,
            {
              'Content-Type': type,
              'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
            },
            { path: relative },
          )
          return
        }
      } catch {
        /* 落到下面的 SPA 回退 */
      }
    }
    await serveIndex(res, webDir)
  }

  /** index 需要按当前部署公网前缀注入运行期配置，因此不能直接走静态文件流。 */
  async function serveIndex(res: ServerResponse, webDir: string): Promise<void> {
    try {
      const index = await fs.readFile(join(webDir, 'index.html'))
      const body = Buffer.from(publicUrl.injectIndex(index.toString('utf8')))
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache',
      })
      res.end(body)
    } catch {
      sendJson(res, 404, { error: 'E_NOT_FOUND' })
    }
  }

  /**
   * 创建锁文件并周期性刷新 mtime（P2-17）。写失败只告警不拦启动：锁是给 CLI 的
   * 并发护栏，数据目录只读之类的情况下服务器照常该能跑（CLI 会退化成"看不到服务器"，
   * 与升级前的行为一致 —— 所以 CLI 与服务器要**同版本上线**）。
   */
  async function acquireLock(): Promise<void> {
    const lockPath = serverLockPath(options.dataDir)
    try {
      await fs.mkdir(options.dataDir, { recursive: true })
      await fs.writeFile(
        lockPath,
        JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }),
        'utf8',
      )
    } catch (error) {
      logger?.warn('写入服务器锁文件失败（CLI 将无法识别服务器在运行）', {
        lockPath,
        error: String(error),
      })
      return
    }
    lockTimer = setInterval(() => {
      const now = new Date()
      void fs.utimes(lockPath, now, now).catch(() => {
        /* 锁文件被外部删掉：下一轮 CLI 会按"无服务器"处理，不刷日志 */
      })
    }, SERVER_LOCK_REFRESH_MS)
    lockTimer.unref?.()
  }

  /** 删除锁文件（close 时调用；删不掉也不影响退出，最坏是让 CLI 等一个陈旧窗口）。 */
  async function releaseLock(): Promise<void> {
    if (lockTimer !== undefined) {
      clearInterval(lockTimer)
      lockTimer = undefined
    }
    await fs.rm(serverLockPath(options.dataDir), { force: true }).catch(() => {
      /* 忽略：残留锁由 mtime 陈旧判定兜底 */
    })
  }

  async function init(): Promise<void> {
    await auth.init()
    if (options.lineWeb !== undefined) {
      lineWeb = await createLineWebAuth(options.lineWeb, publicUrl, options.dataDir, auth)
    }
    await clients.init()
    await files.init()
    await modelServices.init()
    await usage.init()
    await releases.init()
    await plugins.init()
    await push.init()
    allowRegistration = await readAllowRegistration(options.dataDir)
    // 启动清一次过期文件，之后每 15 分钟一轮（unref：不拦进程退出）
    await files.pruneExpired().catch((error) => {
      logger?.error('启动清理过期文件失败', { error: String(error) })
    })
    pruneTimer = setInterval(() => {
      void files.pruneExpired().catch((error) => {
        logger?.error('定期清理过期文件失败', { error: String(error) })
      })
    }, FILE_PRUNE_INTERVAL_MS)
    pruneTimer.unref?.()
  }

  /** 数据目录 config.json 的 `allowRegistration`（缺省 true；读不到 / 解析失败按缺省）。 */
  async function readAllowRegistration(dataDir: string): Promise<boolean> {
    try {
      const raw = await fs.readFile(join(dataDir, 'config.json'), 'utf8')
      const parsed = JSON.parse(raw) as { allowRegistration?: unknown }
      return parsed['allowRegistration'] !== false
    } catch {
      return true
    }
  }

  const running: RunningCenterServer = {
    hub,
    listen(port, host) {
      return new Promise((resolveListen, reject) => {
        void init()
          .then(() => {
            http.once('error', reject)
            http.listen(port, host, () => {
              const address = http.address()
              const actualPort =
                typeof address === 'object' && address !== null ? address.port : port
              // 锁文件在**监听成功之后**创建：端口占用等启动失败不留假锁（P2-17）
              void acquireLock().then(() => {
                resolveListen({ port: actualPort })
              })
            })
          })
          .catch(reject)
      })
    },
    close() {
      if (pruneTimer !== undefined) clearInterval(pruneTimer)
      usage.close()
      return new Promise((resolveClose) => {
        void releaseLock().then(() => {
          clientWss.close()
          webWss.close()
          http.close(() => resolveClose())
        })
      })
    },
  }
  return running
}

// ─────────────── 工具 ───────────────

/** 网页确认页地址：`http(s)://<Host>/#/device?code=<userCode>`（x-forwarded-proto 优先） */
function verifyUrlOf(
  req: IncomingMessage,
  userCode: string,
  publicUrl: ReturnType<typeof createCenterPublicUrl>,
): string {
  if (publicUrl.baseUrl !== undefined) {
    return publicUrl.webUrl(`#/device?code=${encodeURIComponent(userCode)}`)
  }
  const hostHeader = req.headers['host']
  const host = (Array.isArray(hostHeader) ? hostHeader[0] : hostHeader) ?? 'localhost'
  const fwd = req.headers['x-forwarded-proto']
  const proto = (Array.isArray(fwd) ? fwd[0] : fwd) === 'https' ? 'https' : 'http'
  return `${proto}://${host}${publicUrl.webUrl(`#/device?code=${encodeURIComponent(userCode)}`)}`
}

/** 索引条目 → 网页端文件信息（协议 FileEntryInfo；uploadedAt 即内部记录的 at） */
function toFileEntryInfo(record: {
  fileId: string
  clientId: string
  name: string
  size: number
  note?: string
  at: string
  expiresAt: string
  /** 来源标记（本轮）：缺省按 `'client'` 归化（旧索引没有这个键） */
  source?: 'client' | 'web'
}): FileEntryInfo {
  return {
    fileId: record.fileId,
    clientId: record.clientId,
    name: record.name,
    size: record.size,
    ...(record.note === undefined ? {} : { note: record.note }),
    uploadedAt: record.at,
    expiresAt: record.expiresAt,
    // 旧索引没有这个键（= 客户端上传）：只在网页上传时带出来，渲染层据它标注「来自网页」
    ...(record.source === undefined ? {} : { source: record.source }),
  }
}

function normalizeOfficialCapability(value: string): CenterOfficialCapability | undefined {
  return (CENTER_OFFICIAL_CAPABILITIES as readonly string[]).includes(value)
    ? (value as CenterOfficialCapability)
    : undefined
}

async function readRawBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.byteLength
    if (size > limit) throw new Error('E_BODY_TOO_LARGE')
    chunks.push(buffer)
  }
  return Buffer.concat(chunks)
}

async function serveReleaseAsset(
  req: IncomingMessage,
  res: ServerResponse,
  filePath: string,
  immutable: boolean,
): Promise<void> {
  let stat
  try {
    stat = await fs.stat(filePath)
  } catch {
    sendJson(res, 404, { error: 'E_NOT_FOUND' })
    return
  }
  const total = stat.size
  const range = req.headers.range
  let start = 0
  let end = total - 1
  let status = 200
  if (typeof range === 'string' && /^bytes=/.test(range)) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range)
    if (match !== null) {
      const rawStart = match[1] ?? ''
      const rawEnd = match[2] ?? ''
      start = rawStart === '' ? 0 : Number(rawStart)
      end = rawEnd === '' ? total - 1 : Number(rawEnd)
      if (
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        start < 0 ||
        start > end ||
        start >= total
      ) {
        res.writeHead(416, { 'Content-Range': `bytes */${total}` })
        res.end()
        return
      }
      end = Math.min(end, total - 1)
      status = 206
    }
  }
  const headers: Record<string, string> = {
    'Content-Type': filePath.endsWith('.yml')
      ? 'text/yaml; charset=utf-8'
      : 'application/octet-stream',
    'Content-Length': String(end - start + 1),
    'Accept-Ranges': 'bytes',
    'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
  }
  if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${total}`
  res.writeHead(status, headers)
  if (req.method === 'HEAD') {
    res.end()
    return
  }
  const stream = createReadStream(filePath, { start, end })
  stream.on('error', () => res.destroy())
  stream.pipe(res)
}

/** `decodeURIComponent` 对畸形百分号编码会抛错：路由参数一律走这里收敛成 undefined。 */
function safeDecode(value: string): string | undefined {
  try {
    return decodeURIComponent(value)
  } catch {
    return undefined
  }
}

/** 插件归档下载：带校验和与 `Content-Disposition`（桌面市场据此确认落盘文件名）。 */
async function servePluginAsset(
  req: IncomingMessage,
  res: ServerResponse,
  filePath: string,
  fileName: string,
  sha256: string,
): Promise<void> {
  let stat
  try {
    stat = await fs.stat(filePath)
  } catch {
    sendJson(res, 404, { error: 'E_NOT_FOUND' })
    return
  }
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': String(stat.size),
    'Content-Disposition': `attachment; filename="${fileName}"`,
    'X-Checksum-Sha256': sha256,
    'Cache-Control': 'no-store',
  })
  if (req.method === 'HEAD') {
    res.end()
    return
  }
  const stream = createReadStream(filePath)
  stream.on('error', () => res.destroy())
  stream.pipe(res)
}

/** 小文件直出（插件图标等）。 */
async function serveStaticFile(
  req: IncomingMessage,
  res: ServerResponse,
  filePath: string,
  contentType: string,
  cacheControl: string,
): Promise<void> {
  let body: Buffer
  try {
    body = await fs.readFile(filePath)
  } catch {
    sendJson(res, 404, { error: 'E_NOT_FOUND' })
    return
  }
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': String(body.byteLength),
    'Cache-Control': cacheControl,
  })
  if (req.method === 'HEAD') {
    res.end()
    return
  }
  res.end(body)
}

function parseMessage(data: unknown): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(String(data))
    return isRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** hello 字符段上限：登记表 / clients 快照都要落它们，超长即拒绝（防恶意撑爆） */
const HELLO_STRING_MAX = 128

function bounded(value: string): string {
  return value.length > HELLO_STRING_MAX ? value.slice(0, HELLO_STRING_MAX) : value
}

function readHello(raw: Record<string, unknown>): HelloBody | undefined {
  const clientId = raw['clientId']
  if (typeof clientId !== 'string' || clientId.trim() === '') return undefined
  const trimmed = clientId.trim()
  if (trimmed.length > HELLO_STRING_MAX) return undefined
  const capabilitiesRaw = isRecord(raw['capabilities']) ? raw['capabilities'] : {}
  return {
    clientId: trimmed,
    name: typeof raw['name'] === 'string' && raw['name'] !== '' ? bounded(raw['name']) : trimmed,
    version: typeof raw['version'] === 'string' ? bounded(raw['version']) : '',
    platform: typeof raw['platform'] === 'string' ? bounded(raw['platform']) : '',
    mode: typeof raw['mode'] === 'string' ? (raw['mode'] as ModeId) : 'work',
    capabilities: {
      session: capabilitiesRaw['session'] !== false,
      remoteConfig: capabilitiesRaw['remoteConfig'] !== false,
      fileTransfer: capabilitiesRaw['fileTransfer'] !== false,
      // 旧 hello 没有这个键 = 不支持：服务器据此拒绝带附件的 session.input（E_UNSUPPORTED）
      inputAttachments: capabilitiesRaw['inputAttachments'] === true,
      projectManagement: capabilitiesRaw['projectManagement'] === true,
      // 旧 hello 没有这个键 = 不支持：服务器据此拒绝 session.resumeJob（E_UNSUPPORTED）
      resumeJob: capabilitiesRaw['resumeJob'] === true,
    },
  }
}

function bearerOf(req: IncomingMessage): string {
  const header = req.headers['authorization']
  if (header === undefined || Array.isArray(header)) return ''
  const matched = /^Bearer\s+(.+)$/.exec(header)
  return matched?.[1]?.trim() ?? ''
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > MAX_JSON_BODY) throw new Error('body too large')
    chunks.push(chunk as Buffer)
  }
  const parsed = parseMessage(Buffer.concat(chunks).toString('utf8'))
  return parsed ?? {}
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

function sendAuthError(res: ServerResponse, error: unknown): void {
  const status =
    error instanceof AuthError
      ? error.code === 'E_USER_EXISTS' || error.code === 'E_LAST_ADMIN'
        ? 409
        : 400
      : 500
  sendJson(res, status, { error: error instanceof Error ? error.message : String(error) })
}

/** 推送相关错误映射（docs/12 §15）：通道未配置 503 / 主密钥缺失 503 / 参数非法 400 */
function sendPushError(res: ServerResponse, error: unknown): void {
  if (error instanceof PushError) {
    const status = error.code === 'E_INVALID_ARGUMENT' ? 400 : 503
    sendJson(res, status, { error: error.code })
    return
  }
  sendJson(res, 500, { error: 'E_INTERNAL' })
}

/**
 * REST 快捷批复的回执映射（docs/12 §15.5）：hub.runRestCommand 捕获的 result
 * 按错误码映射 HTTP 状态；成功回 200（data 原样带上，ask 的 settled 已在路由里先判）。
 */
function sendRestResult(res: ServerResponse, result: CenterWebServerMessage): void {
  if (result.type !== 'result') {
    sendJson(res, 502, { error: 'E_INTERNAL' })
    return
  }
  if (result.ok) {
    sendJson(res, 200, { ok: true, ...(result.data === undefined ? {} : { data: result.data }) })
    return
  }
  const error = result.error ?? 'E_INTERNAL'
  const status =
    error === 'E_FORBIDDEN'
      ? 403
      : error === 'E_CLIENT_NOT_FOUND'
        ? 404
        : error === 'E_CLIENT_OFFLINE'
          ? 503
          : error === 'E_CLIENT_TIMEOUT'
            ? 504
            : 502
  sendJson(res, status, { error })
}

/**
 * 文件互传 REST 的错误映射（docs/12 §15.8）：客户端闸门 / 离线 / 超时 / 超限分别给
 * 409 / 503 / 504 / 413，其余按 502（与快捷批复同口径，但多了传输特有的错误码）。
 */
function transferErrorStatus(error: string): number {
  switch (error) {
    case 'E_FORBIDDEN':
      return 403
    case 'E_CLIENT_NOT_FOUND':
      return 404
    case 'E_CLIENT_OFFLINE':
      return 503
    case 'E_CLIENT_TIMEOUT':
      return 504
    case 'E_REMOTE_DISABLED':
      return 409
    case 'E_UNSUPPORTED':
      return 501
    case 'E_TOO_LARGE':
      return 413
    case 'E_BAD_ORIGIN':
    case 'E_INVALID_ARGUMENT':
      return 400
    default:
      return 502
  }
}

/** `POST /api/transfer/prepare` 的失败回执（成功由路由自己组装，不套 ok 包装） */
function sendTransferError(res: ServerResponse, result: CenterWebServerMessage): void {
  if (result.type !== 'result') {
    sendJson(res, 502, { error: 'E_INTERNAL' })
    return
  }
  const error = result.ok ? 'E_INTERNAL' : (result.error ?? 'E_INTERNAL')
  sendJson(res, transferErrorStatus(error), { error })
}

/** `POST /api/transfer/send` 的回执（成功把数据摊平，客户端据此读 path） */
function sendTransferResult(res: ServerResponse, result: CenterWebServerMessage): void {
  if (result.type !== 'result') {
    sendJson(res, 502, { error: 'E_INTERNAL' })
    return
  }
  if (result.ok) {
    sendJson(res, 200, { ok: true, ...(isRecord(result.data) ? result.data : {}) })
    return
  }
  const error = result.error ?? 'E_INTERNAL'
  sendJson(res, transferErrorStatus(error), { error })
}

/** 局域网直传的 Origin 校验：http(s) 且必须与 URL.origin 逐字一致（客户端按它做 CORS 绑定） */
function isHttpOrigin(value: string): boolean {
  try {
    const parsed = new URL(value)
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.origin === value
  } catch {
    return false
  }
}
