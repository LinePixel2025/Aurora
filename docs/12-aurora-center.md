# 12 · Aurora Center —— 网页端控制中心

状态：`已定稿`（v0.2.0 随本设计首次落地；2026-09 扩展轮：注册、设备授权登录、确认卡网页批复、文件 24h 管理与自动删除、移动端适配，并删除手动配对令牌；v0.2.5：§6.3 追加 `automation.*` 六命令、§10 追加自动化视图；
v0.3.3：§4/§5 追加 `ask.request` / `ask.resolve`（提问中转）、§6.1 补语音能力位的重连语义、
§10 整节按三栏控制台重写并补验证 harness；2026-10-07：§10 改为官网入口 + 登录后工作台，
公开更新目录提供官网下载信息；2026-10：插件市场（Center 0.5.0）、插件侧栏面板镜像（0.5.1）、
页面型面板参数直传与断流修复（0.5.2）、插件临时对话框清单校验 `ui.dialogs`（0.5.3）；
2026-11-15：鸿蒙遥控台接入（§15：持久会话与令牌轮换、推送登记 / 偏好 / AGC 通道、
待办快照、`web.hello` 连接标识、REST 快捷批复、管理端会话与推送配置）。
2026-12：Web 控制台全站改为编辑杂志风（§10），官方 TTS 对齐客户端三协议（§12）；
文件互传改为**强制双模式**（Center 中转 / 局域网直传，不再自动回落），并开放
文件传输 REST API（§15.8，供鸿蒙 App 适配）：中转按账号角色限额（普通用户 500 MB、
管理员 1 GB），局域网直传不限大小。
当前 Center 服务器包版本为 **0.9.4**。）

Aurora Center 是与 Aurora 桌面客户端配套的**独立服务器 + Web 控制台**：

- 安装了 Aurora 的客户端可以连接到 Center，Center 的 Web 端能远程给某个客户端的
  Aurora 发送指令（**单开一个 Session**）、接收回答；
- 用户要求客户端 Aurora 发送文件时，Agent 通过 `center_send_file` 工具把文件传到
  Center，网页端直接下载；
- Center 可以远程修改客户端的一定配置（Agent 各项开关、切换模式），但受客户端侧
  **白名单**约束（见 §7）；
- 服务器是**纯 Node 程序**，Windows / Linux 均可运行，带 `aurora-center` CLI
  （一键启动、建账户、自更新）；
- Web 端外观与桌面端同源：**HarmonyOS Sans**、大圆角卡片、克制的灰阶与毛玻璃顶栏。

## 1. 总体拓扑

### 网页向客户端发送文件

文件页/控制台选择在线设备后可选择本机文件发送，并先选定传输方式
「Aurora Center 中转」或「局域网直传」。**选定即强制**，不再自动回落：
中转走 `POST /api/transfer/prepare`（`mode: 'relay'`，先按账号角色预检限额）→
`POST /api/transfer/upload` 上传到 Center → `POST /api/transfer/send` 下发 `file.send`
并等客户端落盘回执；局域网走 `POST /api/transfer/prepare`（`mode: 'lan'`）→ 服务器
转成客户端 `file.prepare`，拿到私网 IPv4、随机端口与一次性令牌 → 网页并行探测这些
地址 → 命中即直传。任一模式失败都直接给出原因（客户端不支持 / 未允许 / 无可达私网
地址 / 探测失败 / 上传未确认 / 超限），由用户自行切换模式重试。

直传服务按需启动，复用 `center.allowFileTransfer`；**局域网直传不受
`center.maxFileMb` 限制**（不限文件大小，仍校验声明大小、实际字节数、文件名与 Origin）。
Center 中转按登录账号的角色限额：**普通用户 500 MB、管理员 1 GB**（`GET /api/transfer/limits`
可查）；同一套接口也供鸿蒙 App 使用（§15.8）。只接受由 Center 已授权命令 / 接口签发的
短期令牌，并绑定文件名、大小与网页 Origin。令牌五分钟有效，只允许一次写入，最多保留
20 个待投递请求。传输先写随机临时文件，校验字节数后以排他创建方式落到系统下载目录，
同名自动改名。关闭 Center、连接断开或凭据变化即撤销直传服务与在途请求。直传写入开始
后失败需用户重试，不自动中转产生重复文件。旧客户端不支持 `file.prepare` 时，局域网
模式明确报 `E_UNSUPPORTED`，不回落中转。


```
┌──────────────┐  WebSocket(出站, Bearer 登录令牌)  ┌───────────────────────────┐
│ Aurora 桌面端 │ ────────────────────────────────▶ │ Aurora Center (packages/  │
│ main/center/ │ ◀──────── cmd / event ─────────── │ center，纯 Node)          │
└──────────────┘   HTTP POST /api/ingest/files    │  ├─ HTTP + WS 服务器       │
                                                  │  ├─ Web UI (dist-web SPA) │
                                                  │  └─ 数据目录 ~/.aurora-   │
┌──────────────┐  REST 登录 + WS 订阅              │      center/              │
│ 浏览器（用户/ │ ────────────────────────────────▶ └───────────────────────────┘
│ 管理员）     │ ◀──────── clients/event ─────────
└──────────────┘
```

- **客户端 → Center 的连接是客户端发起的出站 WebSocket**，Center 中转只需服务器可达。
  局域网直传期间客户端临时监听随机端口，网页探测可达后直接上传。
- Center 单进程单端口：`/api/*`（REST + WS 升级）、`/api/ingest/*`（客户端上传）、
  其余路径静态服务 Web UI（`packages/center/dist-web/`，SPA 用 hash 路由）。

## 2. 模块与数据

### 2.1 代码位置

| 模块 | 位置 | 说明 |
|---|---|---|
| 协议类型 | `packages/shared/src/center/protocol.ts` | 客户端 / 服务器 / Web 三方共享的 JSON 契约（纯类型，无 Node 依赖，渲染层可 `import type`） |
| 服务器 | `packages/center/src/` | 纯 Node：`server.ts`（HTTP+WS 装配）、`auth.ts`（账户/令牌）、`hub.ts`（路由）、`clients.ts`、`files.ts`、`store.ts`（数据目录持久化）、`update.ts`（自更新）、`cli.ts` |
| Web UI | `packages/center/web/` | Vue 3 + vite SPA，构建到 `packages/center/dist-web/`（服务器静态服务） |
| 客户端连接器 | `apps/desktop/src/main/center/` | `connector.ts`（WS 客户端 + 重连）、`remote-control.ts`（远程配置）、`session-bridge.ts`（远程会话） |
| Agent 工具 | `packages/agent-core/src/tools/center.ts` | `center_status` / `center_send_file`（经 `CenterPort` 注入，内核不碰网络） |

### 2.2 Center 数据目录（默认 `~/.aurora-center`，`--data` / `AURORA_CENTER_DATA` 可改）

| 文件 | 内容 |
|---|---|
| `config.json` | `{ version, port, host }` 服务器自身配置 |
| `users.json` | 用户账户：`{ id, username, role: 'admin'\|'user', passHash, passSalt, createdAt }`（密码 scrypt 哈希，绝不存明文；`config.json` 的 `allowRegistration` 控制是否开放自助注册，默认开） |
| `tokens.json` | 客户端令牌（账号登录 / 设备授权颁发）：`{ id, userId, tokenHash(SHA-256), label, clientId, createdAt, revokedAt? }` —— **令牌明文只在登录 / 授权响应时出现一次**；同 `clientId` 重登自动吊销旧令牌 |
| `clients.json` | 已登记客户端：`{ clientId, name, ownerUserId, version, platform, firstSeenAt, lastSeenAt, lastMode, revokedAt? }` |
| `files/<fileId>-<name>` + `files/index.json` | 客户端上传文件的暂存与索引；**每条带 `expiresAt`（上传 + 24h），过期自动清理**（启动清一次 + 每 15 分钟一轮） |
| `server.lock` | **服务器运行标记**（v0.2.9）：`{ pid, startedAt }`，`start` / `listen` 成功后创建、`close()` 删除、每 15s 刷 mtime —— CLI 的 `users` 写命令据它拒绝与运行中服务器并发写 `users.json`（§9）；mtime 超过 60s 未刷新视为崩溃残留（当作无服务器） |
| `sessions.json` | **持久网页会话**（§15，鸿蒙 App 登录）：`{ id, userId, tokenHash, label, clientKind, createdAt, expiresAt }`；只存哈希，TTL 90 天，每用户 ≤ 10 条；临时网页会话仍只在内存 |
| `push-devices.json` | 推送设备登记（§15）：`{ id, userId, sessionId, platform, tokenHash, tokenEnc, deviceName?, appVersion?, createdAt, lastSeenAt }`；push token 经 SecretBox 加密，每用户 ≤ 10 台 |
| `notification-prefs.json` | 每用户通知偏好（§15）：`{ confirm, ask, file, sessionDone }`，缺省 `confirm/ask/file` 开、`sessionDone` 关 |
| `push-config.json` | AGC 推送通道配置（§15）：`{ enabled, projectId, keyId, subAccount, privateKeyEnc, category, algorithm, testMessage }`；私钥经 SecretBox 加密，主密钥缺失时推送视为未配置 |

所有 JSON 落盘沿用仓库约定：**原子写（临时文件 + rename）**，读损坏备份后重建。

## 3. 鉴权模型

| 主体 | 凭据 | 能做什么 |
|---|---|---|
| 网页用户（`role: 'user'`） | REST `POST /api/auth/login`（或注册后自动登录）换会话令牌（随机 32B hex，内存持有，7 天过期） | 看到**自己名下**的客户端；对自己的客户端发起会话 / 远程配置 / 批准确认卡 / 收发文件管理 |
| 网页管理员（`role: 'admin'`） | 同上 | **看到并控制所有客户端**（跨属主"超限控制"）；管理用户（增删、重置密码）；吊销客户端 |
| Aurora 客户端 | 客户端令牌（WS 握手 `Authorization: Bearer`） | 维持长连接、收命令、传事件、上传文件；一个令牌**创建即绑定**一个 `clientId`，不得复用到第二台机器 |

- 首个管理员由 CLI 创建（`aurora-center init` / 首次 `start` 自动生成并打印一次性密码）。
- **自助注册**：`POST /api/auth/register`（用户名 3–32 位字母数字下划线连字符、密码 ≥ 8 位），
  成功即创建 `role:'user'` 并直接登录；服务器 `config.json` 的 `allowRegistration`（默认 true）
  可整体关闭。
- **客户端接入主路径是设备授权登录**（v0.2.2 起；**v47 起设置页只保留这一条**）：
  桌面端设置页的服务器地址**固定为官方 Center**（`CENTER_SERVER_URL`，只读、不可改向），
  点「登录账户」→ `POST /api/client/device/start`
  取得设备码与确认页地址 → 自动打开浏览器进入 Center 网页 `#/device?code=<userCode>` →
  用户在网页**注册 / 登录后一键确认** → 客户端轮询 `POST /api/client/device/poll`
  拿到令牌自动接入（§4.3）。适合不想在桌面端输入密码的场景，网页上还可以顺带完成注册。
- **账号登录端点保留用于兼容**：`POST /api/client/login` 仍接受 `{ username, password, clientId }`
  并颁发**归属该用户、创建即绑定该 `clientId`** 的客户端令牌（§4.2；旧客户端 / 测试可用），
  令牌由客户端存入安全存储（`center.token` 凭据链路）并自动连接。每次登录都会重发新令牌并
  **吊销同 `clientId` 的旧令牌**；密码本身**绝不落盘**。桌面端设置页**不再提供服务器地址 /
  Center 账号 / 密码输入与「密码登录」按钮**，也不再调用 `center:login`
  （主进程 IPC 与服务器端点都仍在，仅兼容保留）。
- 一个用户可以同时在多台机器登录（每台一个 `clientId`，各自持有独立令牌）；每个用户
  （除管理员）在网页端**只能看到自己名下的客户端**，事件（会话 / 文件 / 确认卡）也只
  路由给属主 + 管理员。
- **认证端点限速**（v0.2.9）：`/api/auth/login` 与 `/api/client/login` 共用一把按**源 IP**
  的滑动窗口计数器（**只记失败**：成功登录不消耗额度），窗口内失败达 **5 次 / 分钟** 后
  返回 `429 {"error":"E_RATE_LIMITED"}`（此后连正确密码也一并挡住，直到窗口滚过）；
  `/api/auth/register` 10 次/分钟、`/api/client/device/start` 30 次/分钟（各作用域独立）。
  源 IP 取 socket 地址（`req.socket.remoteAddress`），**不读 `x-forwarded-for`** ——
  默认不信任 `x-forwarded-for`；只有容器监听回环地址、由可信同机反代转发时设置
  `AURORA_CENTER_TRUST_PROXY=1`，限速才采用代理给出的首个客户端地址，否则所有请求会共用一个键。
  限速只作用于上述认证端点：WS 心跳、`/api/me` 等常规 API 不受影响。参数集中在
  `server.ts` 的 `AUTH_RATE_LIMITS`。
- **密码校验异步**（v0.2.9）：`scryptSync` → `crypto.scrypt`（线程池），登录 / 注册 / 改密
  不再阻塞事件循环（同步版每次约 32ms，公网穷举几十 req/s 就能让 WS 心跳被误判超时）。
- **网页会话表有界**（v0.2.9）：颁发会话时清扫过期项，并按上限（默认 10000 条）淘汰最旧。
- **属主跟随当前有效令牌**：客户端 hello 登记时 `ownerUserId` 以其令牌属主为准 ——
  设备被释放（令牌吊销）后由另一账号登录即可接管归属；属主未释放前，登录（409
  `E_CLIENT_BOUND`）与设备授权确认都会拒绝抢注。
- Web 会话令牌与客户端令牌都只存哈希，泄露数据库不等于泄露凭据。

### 3.1 LineWeb 统一登录

- Center 配置 `AURORA_CENTER_LINEWEB_ISSUER`、`AURORA_CENTER_LINEWEB_CLIENT_ID` 与
  `AURORA_CENTER_LINEWEB_CLIENT_SECRET` 后启用。使用 `AURORA_CENTER_PUBLIC_BASE_URL` 生成
  精确回调地址 `<公网基址>/api/auth/lineweb/callback`，生产使用 HTTPS。
- 首次用 Center 原账号登录，在工作台「账号」输入当前密码，再到 LineWeb 授权。Center
  在开始和完成绑定时校验同一份本地会话，并持久化 `(iss, sub)` 与本地账号 ID 的一对一关联。
  一个签发方下每个账号只可关联一个身份。关联冲突保留原记录。
- 登录页与设备授权页提供「使用 LineWeb 登录」。已绑定且仍存在的 Center 账号可直接登录；
  未绑定的身份不创建账号，而是当场切换为「绑定已有账号」表单。用户输入原 Center 用户名和
  密码后完成绑定并直接登录，无需先进入「账号」页。已有密码登录与「账号」页主动绑定保留。
- 快捷绑定复用当前经 OIDC 验证的身份事务，有效期五分钟且只消费一次。密码错误不丢失事务，
  可继续重试并共用登录失败限速；身份或 Center 账号已有其他关联时整次失败并保留原记录。
  登录成功后继续使用原 Center 账号的角色、设备和数据。
- 授权事务以短期 HttpOnly Cookie 关联浏览器，校验 state、nonce、PKCE S256、ID Token
  和 UserInfo。回调消费一次事务，网页同源 POST 提取结果。凭据与令牌不进入重定向地址。
  Center 退出只销毁 Center 会话。

## 4. 协议（`packages/shared/src/center/protocol.ts`）

三方向消息都是 `{ type, ... }` JSON。**协议演进只增不改**：消费方对未知 `type` 一律忽略。

### 4.1 客户端 ⇄ 服务器（长连 WS）

```
客户端 → 服务器
  { type: 'hello', hello: ClientHello }        // 连接后第一条；ClientHello 含 clientId/name/version/platform/mode/capabilities
  { type: 'status', status: ClientStatus }     // 状态快照（连接后、配置/模式变更时）
  { type: 'result', requestId, ok, data?, error? }
  { type: 'session.event', sessionId, event }  // event 为内核 AgentEvent 原样转发（JSON 可序列化）
  { type: 'confirm.request', request }         // 敏感工具确认请求（ConfirmRequestPayload：confirmId/sessionId/toolName/input/createdAt/expiresAt）
  { type: 'ask.request', request }             // 向用户提问的请求（AskUserRequestPayload，v0.3.3；§5 第 4 步）
  { type: 'ask.settled', requestId, sessionId, outcome }  // 提问已在客户端结算（本轮；outcome = answered/skipped/timedOut/aborted）
  { type: 'plugin.event', pluginId, panelId, event, payload? }  // 插件面板推送（§6.5）；只投给订阅者

服务器 → 客户端
  { type: 'welcome', serverVersion, clientId }
  { type: 'cmd', cmd: CenterCommand }
  { type: 'ping' }                             // 心跳；客户端回 'pong'（在 result 通道之外固定处理）

CenterCommand =
  | { kind: 'session.input',  requestId, sessionId, text, attachments?: [{fileId, name}] }  // 网页图片随消息上行（2026-10-18，§5）
  | { kind: 'session.abort',  requestId, sessionId, agentRequestId }
  | { kind: 'config.get',     requestId }
  | { kind: 'config.update',  requestId, patch }      // 白名单校验后落到 SettingsStore（§7）
  | { kind: 'mode.switch',    requestId, mode }       // 等价 config.update 的 modes.current，语义独立成命令
  | { kind: 'confirm.resolve', requestId, confirmId, approved }  // 网页端确认卡批复的转发
  | { kind: 'ask.resolve', requestId, sessionId, answers, skipped?, answersByQuestion? }  // 网页端提问卡作答的转发（v0.3.3，§5）；result.data 携带 { settled }
  | { kind: 'session.history', requestId, sessionId } // 历史回放（v0.2.4，§6.3）；result.data 携带 CenterSessionHistoryMessage[]
  | { kind: 'session.readImage', requestId, sessionId, imageId } // 对话图片读取（v27，§14）；result.data 携带 { dataUrl, name, mime }，服务器不缓存
  | { kind: 'session.setModel', requestId, sessionId, providerId?, model }  // 会话级模型覆盖（本轮，§6.3）；model 为空串 = 清除覆盖
  | { kind: 'session.resumeJob', requestId, sessionId, jobId }  // 受限的远程续跑（阶段 03，§6.6）；只接受已授权的 center- 会话暂停任务，回执 data 携带 { agentRequestId, sessionId, jobId }
  | { kind: 'file.send',      requestId, fileId, name, size }  // 服务器 → 客户端下发文件（本轮，§5）；客户端用自身令牌下载后落盘
  | { kind: 'stt.transcribe', requestId, audioBase64, mime }  // 语音识别中转（v0.3.2，§6.4）；客户端用本机已配 provider 转写
  | { kind: 'tts.synthesize', requestId, text }               // 朗读合成中转（v0.3.2，§6.4）；result.data 携带 { audioBase64, mimeType }
  | { kind: 'plugin.panelData', requestId, pluginId, panelId, method?, params?, values? }  // 插件面板调用（§6.5）；result.data 携带 { schema?, toast?, data? }
  | { kind: 'plugin.subscribe', requestId, pluginId, panelId }    // 订阅面板事件（§6.5）；同一连接同面板只下发一次
  | { kind: 'plugin.unsubscribe', requestId, pluginId, panelId }  // 退订（§6.5）
```

- `sessionId` 由**服务器分配**，固定形如 `center-<短随机串>`（客户端渲染层据此把
  远程会话与本地会话区分开）。
- 客户端收到 `session.input` 后走与 `chat:send` **同一条** `agent.send()` 通路
  （`origin: 'center'`，docs/06 §4.1 的 job 体系照常生效）；`E_BUSY` / `E_NO_MODEL`
  等错误自然以 `session.event`（error 事件）回传网页端。

#### 上线 / 下线的时效（2026-09-29 提速）

网页端的「在线」= **此刻服务器上还有没有这条连接**（`hub.clientConns`），
每次变化都由 `broadcastClients()` 推全量快照（**没有轮询**）。因此各段耗时上限就是
用户感知的「上线 / 下线快慢」，逐段定值如下：

| 环节 | 触发 | 现状 | 旧值 |
|---|---|---|---|
| 上线（HTTP 升级 → `hello` → 注册 → 广播） | 客户端 `start()` 拨号 | 毫秒级（注册后**立即**广播，不等心跳） | 同 |
| 下线（正常退出 / 关窗口） | WS `close` 帧 | 毫秒级 | 同 |
| 下线（半开连接：拔网线 / 休眠 / 硬杀） | 服务器心跳判死 | 15s 一拍 × **2 拍** = 最坏 **30s** 后 `terminate()` | 30s × 3 = 90s |
| 客户端检测服务器失联 | 客户端心跳看门狗 | 45s 无 `ping` 即主动断开重连（`SERVER_PING_TIMEOUT_MS`），不等 TCP 超时 | 无（只有服务端兜底） |
| 客户端重连 | 退避计时器 | 1s 起、指数、**5s 封顶** + ±20% 抖动 | 30s 封顶 |
| 网页端自己掉线后重连 | WS `onclose` | 1s 起、指数、**5s 封顶** | 15s 封顶 |
| 桌面端启动到拨号 | `bootstrap()` 末尾 | MCP 建连**不再阻塞**（`void mcp.start()`，此前单台连不上的 MCP 服务器可推迟最多 30s） | 串行 `await` |

`hub.removeClient(clientId, conn)` 带**连接身份校验**：同一 clientId 的重连场景下，
旧 socket 迟到的 `close` 不会把刚注册的新连接删掉（否则设备会显示离线且要等下次重连才恢复）。

Web UI 的两处消费口径：控制台（`ClientList`）与**管理端「全部客户端」表**都读同一份
WS 快照（管理端的 REST 只做首次水合），页面停留期间在线位随推送实时变 —— 管理端此前是
一次性 REST 快照，停在那一页永远看不到变化。

### 4.2 网页 ⇄ 服务器

REST：`POST /api/auth/login`、`POST /api/auth/register`（§3）、`POST /api/client/login`（**兼容保留，无需已登录**：
客户端用 `{ username, password, clientId }` 换客户端令牌）、**设备授权三端点**（§4.3，`start` / `poll`
无需登录，`authorize` 需网页会话）、`GET /api/me`、`GET /api/clients`（按角色过滤）、
`GET /api/files`（文件清单，属主过滤）、`GET /api/files/:fileId`（**网页会话**鉴权下载）、
`POST /api/uploads`（旧入口：网页上传给指定客户端，`?clientId=` 目标；网页会话鉴权；
语义同 `POST /api/transfer/upload`，保留兼容）、
`GET /api/transfer/limits`、`POST /api/transfer/prepare`、`POST /api/transfer/upload`、
`POST /api/transfer/send`、`GET /api/transfer/download/:fileId`（§15.8，文件互传 REST API，
网页与鸿蒙共用）、
`DELETE /api/files/:fileId`（属主或管理员删除）、管理员 `POST /api/users`、`GET /api/admin/clients`、
`DELETE /api/users/:id`、`DELETE /api/admin/clients/:id`（吊销客户端）。
另有公开只读 `GET /api/updates/current`：返回当前 `CenterReleaseInfo`（未发布时
`{ current: null }`），供官网下载区与桌面客户端直接拿到版本、安装包 URL、size、sha512
与可选 Markdown 更新说明 `releaseNotes`；它与 `latest.yml` / 已登记资产的公开下载同属更新源，
不走登录鉴权。
另有一条**客户端令牌**鉴权的下载路由 `GET /api/client/files/:fileId`（**本轮**，`Bearer <clientToken>`
+ `X-Client-Id`）：`file.send` 命令里客户端据此把文件拉回本机 —— 原有的 `/api/files/:id` 只认网页会话，
客户端令牌拿不到，两条路由的鉴权口径不可互换。

WS（登录令牌经 `?token=` 传递——浏览器 WebSocket 无法自定义请求头）：

```
网页 → 服务器
  { type: 'session.create', requestId, clientId }
  { type: 'session.input',  requestId, clientId, sessionId, text, attachments?: fileId[] }  // 图片附件先 POST /api/uploads（2026-10-18，§5）
  { type: 'session.abort',  requestId, clientId, sessionId, agentRequestId }
  { type: 'config.get',     requestId, clientId }
  { type: 'config.update',  requestId, clientId, patch }
  { type: 'mode.switch',    requestId, clientId, mode }
  { type: 'confirm.resolve', requestId, clientId, confirmId, approved }
  { type: 'ask.resolve', requestId, clientId, sessionId, answers, skipped?, answersByQuestion? }  // 提问卡作答（v0.3.3，§5）
  { type: 'session.history', requestId, clientId, sessionId }  // 历史回放（v0.2.4，§6.3）
  { type: 'session.setModel', requestId, clientId, sessionId, providerId?, model }  // 会话级模型（本轮，§6.3）
  { type: 'session.resumeJob', requestId, clientId, sessionId, jobId }  // 受限的远程续跑（阶段 03，§6.6）；回执 data 携带 { agentRequestId, sessionId, jobId, replayed? }
  { type: 'file.send', requestId, clientId, fileId }           // 把暂存文件推给该客户端落盘（本轮，§5）
  { type: 'stt.transcribe',  requestId, clientId, audioBase64, mime }  // 语音识别中转（v0.3.2，§6.4）
  { type: 'tts.synthesize',  requestId, clientId, text }               // 朗读合成中转（v0.3.2，§6.4）
  { type: 'plugin.panelData', requestId, clientId, pluginId, panelId, method?, params?, values? }  // 插件面板调用（§6.5，只认属主）
  { type: 'plugin.subscribe', requestId, clientId, pluginId, panelId }    // 订阅面板事件（§6.5）
  { type: 'plugin.unsubscribe', requestId, clientId, pluginId, panelId }  // 退订（§6.5）

服务器 → 网页
  { type: 'clients', clients: ClientInfo[] }              // 连接后与每次变动时的全量快照
  { type: 'client.status', clientId, status }             // 单个客户端状态/元数据更新
  { type: 'client.event',  clientId, sessionId, event }   // 转发的会话事件
  { type: 'result', requestId, ok, data?, error? }
  { type: 'file.received', fileId, clientId, name, size, note?, at }
  { type: 'confirm.request', clientId, sessionId, request }  // 客户端转来的确认卡
  { type: 'ask.request', clientId, sessionId, request }      // 客户端转来的提问卡（v0.3.3）；网页重连时服务器回放未过期项
  { type: 'ask.settled', clientId, sessionId, requestId, outcome }  // 提问已在客户端结算（本轮），网页据此收起卡片
  { type: 'plugin.event', clientId, pluginId, panelId, event, payload? }  // 插件面板推送（§6.5）；只投给订阅者且只认属主
```

路由规则（`hub.ts`）：命令按 `clientId` 找到该客户端的连接；`session.event` / `confirm.request` /
`ask.request` / `file.received` 按**会话 / 客户端属主**（发起 `session.create` 的网页用户）+
全部管理员回传；`confirm.resolve` / `ask.resolve` 只转发给该客户端的连接。属主关系由服务器记账
（`sessionId → webUserId`），不信任客户端自报。

**确认卡与提问卡的两处差异**（都源于提问窗口更长，180s vs 60s）：

| | 确认卡（v0.2.2） | 提问卡（v0.3.3） |
|---|---|---|
| 触发者 | 敏感工具（`sensitivity: 'confirm'`）执行前 | `ask_user` 工具（`safe` 级，不进确认链） |
| 超时 | 60s，超时**按拒绝** | 180s，超时**按「用户未回答」**继续（模型说明假设） |
| 客户端离线 | 补发队列（FIFO 20，重连 flush） | 同款补发队列 |
| 网页刷新后 | **不回放**（窗口短，属既有行为） | **回放未过期项**（`pendingAsks`，见下），否则刷新一下就永远答不上 |
| 客户端先作答/超时 | 本地结算即结束（网页卡随之失效） | 客户端上行 `ask.settled`（本轮）→ 服务器摘除 `pendingAsks` 并广播，网页卡**立即收起** |

`hub` 的 `pendingAsks`（requestId → 请求体）只在内存里、按 requestId 幂等覆盖，
在 `ask.settled`（客户端结算，本轮）、网页 `ask.resolve`、或过期后被清除；客户端断开
（`dropClientSessions`）时**连同该客户端的条目一起清** —— 否则离线陈旧提问会被新页签回放、
点了必然得到 `E_CLIENT_OFFLINE`。`registerWeb` 时随 `sendStatusTo` 一起回放未过期项 ——
**不新增任何持久化**（与"服务器不缓存会话内容"同口径，这里缓存的是一条尚未结算的待答问题）；
提问的**长期留痕**在客户端（会话文件 `asks` sidecar，§5），历史回放时随 `session.history` 回来。

### 4.3 设备授权登录（docs/12 §3 客户端接入主路径）

```
POST /api/client/device/start    { clientId }                    （无需登录）
  → { deviceCode, userCode, verifyUrl, expiresAt, intervalMs }    deviceCode 43 位随机、
                                                                   userCode 形如 ABCD-1234
                                                                   （展示给用户核对）、10 分钟有效
POST /api/client/device/poll     { deviceCode, clientId }        （无需登录；按 intervalMs 轮询）
  → { status: 'pending' } | { status: 'approved', token, username }
    | { status: 'expired' } | { status: 'denied' }                approved / denied / expired 后挑战删除
POST /api/client/device/authorize { deviceCode, approve }        （需网页会话；网页端 #/device 页调用）
  → approve=false 置 denied；approve=true 校验属主护栏（clientId 已绑其他账号 → 409 且挑战置 denied）
    后用 mintClientToken 为当前网页用户颁发并绑定 clientId
GET /api/client/device/info?code=<userCode>                      （无需登录；#/device 页把
  → { deviceCode, expiresAt }                                      URL 里的 userCode 换回 deviceCode）
```

- 挑战**只存内存**（重启即失效，客户端重新发起即可），`start` 时先清扫过期项；表有上限
  （默认 1000 条，v0.2.9），超限**淘汰最旧**——既不永续增长，也不给"刷满上限把新设备挡在
  门外"的攻击留口子。该端点另有 30 次/分钟的按源 IP 限速（§3）。

流程：客户端设置页点「登录账户」→ start → `shell.openExternal(verifyUrl)` 打开浏览器 →
用户在网页注册 / 登录并确认 → 客户端轮询 approved 拿令牌落 `center.token` 凭据链路、自动重连。

## 5. 远程会话与文件发送

1. 网页端对某客户端点「新建会话」→ `session.create` → 服务器分配 `center-*` sessionId
   并记账属主 → 网页端进入会话视图；
2. 用户输入 → `session.input` → 服务器包成 `cmd` 发给客户端 → 客户端
   `agent.send({ sessionId, text, origin: 'center' })`；
3. 客户端把该会话的全部 AgentEvent（正文增量 / 思考 / 工具卡 / 任务清单 / 子代理 / done / error）以
   `session.event` 回传 → 服务器按属主路由 → 网页端按 `messageId` 聚合渲染；
4. **敏感工具确认（v0.2.2 起）**：远程会话中工具触发确认卡时，客户端在弹**本机**确认卡的
   同时把 `confirm.request` 推给 Center → 网页端（属主 / 管理员）看到工具名、入参摘要与
   倒计时，可「批准 / 拒绝」→ `confirm.resolve` 转回客户端调 `proactive.resolve`。两条通道
   先到先得（`proactive.resolve` 对已结算 confirmId 幂等）；客户端离线 / 超时（默认 60s）
   一律按拒绝。
   **推送范围（v0.2.4 起）**：仅 `center-` 前缀会话全量推送（v0.2.3 曾对本地会话的
   `center_send_file` 也推送；v0.2.4 起该工具改为直接发送、不再走确认链路，本地会话
   不再有需要推网页端的确认卡）；连接器短暂离线期间的
   确认请求进**补发队列**（FIFO 上限 20 条，重连后 flush；长时间离线仍按本地 60s 超时拒绝）。
   网页端除会话视图内的卡之外，另有**全局待批复确认卡栏**（ConsoleView 顶部）展示所有未过期
   请求——本地会话来源的请求没有会话视图，只能在这里批复；
   **向用户提问（`ask_user`，v0.3.3 起；本轮补齐流内渲染与留痕）**：Agent 在远程会话里调用
   `ask_user` 时，客户端在弹本机提问卡的同时把 `ask.request` 推给 Center
   （`AskUserService.onRequest` → 仅 `center-` 前缀会话上行，离线进同一补发队列）→
   网页端在**该会话的消息流内**渲染提问卡（未打开该会话时另在顶部待办栏列一条，点进去即可作答，
   两处都可答、与会话内本地卡**先到先得**）→ 作答经 `ask.resolve` 转回客户端调
   `AskUserService.resolve`（已结算 / 未知 requestId 返回 `false`，网页端据此提示"已失效"）→
   Agent 在**同一次请求内**拿到答案继续。多问卡的 `questions` / `allowCustom` 与作答的
   `answersByQuestion` 全链透传（v0.3.5 起，此前网页端只按首问降级渲染、逐问作答会被拍平）。
   超时（180s）/ 跳过 / 中止都按「用户未回答」结算，模型说明假设后继续，不挂死；网页刷新后
   服务器回放未过期的提问（`pendingAsks`，§4.2）。**客户端先作答 / 超时 / 中止时上行
   `ask.settled`（本轮）**：服务器摘除 `pendingAsks` 并广播，网页卡立即收起 ——
   此前本地结算不外发，网页卡会一直挂着倒计时、直到用户点了提交才被告知已失效。
   提问的**长期留痕**（问题、选项、作答、结算原因）随会话文件持久化（`StoredSession.asks`），
   历史回放（第 7 步）时作为 `kind: 'ask'` 的条目回到网页端，渲染成**只读的已结算卡**
   —— 刷新页面 / 换设备后「刚才问了什么、答了什么」仍然可见；
5. 「发送文件」：用户在远程会话里让 Agent 发文件 → Agent 调 `center_send_file`
   （§8）→ 客户端 HTTP `POST /api/ingest/files`（客户端令牌鉴权，尺寸上限 =
   min(`center.maxFileMb`（1–1024）, Center 账号中转限额：普通 500 MB / 管理员 1 GB)）→
   服务器落盘并 `file.received` 通知 → 网页端出现
   下载卡（`GET /api/files/:fileId`，属主或管理员可下载）。**所有上传文件 24h 后自动删除**
   （索引带 `expiresAt`，启动 + 每 15 分钟清理一轮）；`#/files` 文件管理页可查看 / 下载 /
   手动删除（§10）。`center_send_file` **不逐次确认、直接发送**（v0.2.4：闸门在配置层
   —— `center.enabled` / `center.allowFileTransfer` / `center.maxFileMb`，见 §8 与
   docs/06 §11.2）；
   **反方向「网页 → 客户端」（强制双模式）**：网页端在控制台对选中设备点「发送文件」
   （或文件管理页对某条暂存文件点「发送到客户端」）→ 先选定中转 / 局域网（§1）→
   中转：`POST /api/transfer/upload`（网页会话鉴权，`?clientId=` 指目标）把文件存进同一个
   `FileStore`（`source: 'web'` 标记来源）→ `POST /api/transfer/send` 下发 WS `file.send`
   → 服务器查索引补齐 name/size → 客户端校验 `center.allowFileTransfer`，再用**自身令牌**
   走 `GET /api/client/files/:fileId` 流式拉回，落盘到本机下载目录（重名追加 ` (1)`；
   中转接收上限固定 1 GB，实际额度由 Center 按账号角色判定）；局域网：
   `POST /api/transfer/prepare`（`mode: 'lan'`）→ `file.prepare` 凭据 → 直传，**不限文件大小**。
   客户端显示不受普通提醒时长约束的流光进度卡，包含进度、实时速度与传输方式
   （局域网直传 / Center 中转），允许用户手动关闭，回执带 `{ path }`。
   `file.send` 的待回执超时**放宽到 30 分钟**（1 GB 大文件在慢网下也远超 10 分钟，否则服务器会先超时
   把成功下载报成 `E_CLIENT_TIMEOUT`）；**旧入口**：`POST /api/uploads` + WS `file.send`
   仍保留兼容，语义与 `POST /api/transfer/upload` + `POST /api/transfer/send` 相同。
   **网页图片随消息上行（2026-10-18）**：网页端 composer 粘贴图片 → `POST /api/uploads`
   存进同一个 `FileStore`（`source: 'web'`）→ 发送时 `session.input` 额外带
   `attachments: [fileId…]` → 服务器按 `fileLookup` 校验（最多
   `CENTER_INPUT_ATTACHMENT_LIMIT = 5` 张、单张 ≤ `CENTER_INPUT_IMAGE_MAX_BYTES = 8 MiB`、
   文件来源必须就是目标客户端）并补齐 `name` → 客户端**用自身令牌**从
   `GET /api/client/files/:fileId` 下载到 `<userData>/center-attachments/<时间戳>-<随机>/`
   → 交给与 `chat:send` 同一条 `prepareAttachments` 链路（图片进多模态分片，vision 关闭时
   如实降级成“未读取”文案）。带附件的 `session.input` 待回执超时放宽到 5 分钟；
   目标客户端必须在 `ClientStatus.center.inputAttachments` 上报 `true`（旧客户端缺省 false，
   服务器回 `E_UNSUPPORTED`、网页端不提供粘贴），避免图片被静默丢掉。
   上传文件仍按 24h 自动过期；客户端侧目录按时间戳保留最近 50 个。
   **客户端文件传输页（2026-12）**：主界面左栏固定项「文件传输」按时间倒序列出本机
   成功上传到 Center（`center_send_file`）以及从 Center 接收的文件（`file.send` 中转 /
   局域网直传），支持全部 / 接收 / 发送筛选、文件名搜索、打开文件与资源管理器定位。
   记录元数据独立落 `<userData>/center-file-transfers.json`（方向、来源/去向、通道、
   文件名、大小、完成时间、fileId、本地路径），不保存文件正文、不进入配置 Schema、
   不提升 `CONFIG_VERSION`；UI 经 `center:transfers` / `center:transfersChanged` 读取与刷新，
   打开动作只按记录 id 由主进程解析，渲染层不直接获得任意路径打开能力。
6. **会话管理（v0.2.3 起，仅 `center-` 会话，§6.3）**：网页端可枚举客户端的远程会话
   （`session.list`）、让客户端主界面切到某个会话（`session.activate`）、为会话开关
   **客户端左栏可见性**（`session.visibility`，缺省可见，隐藏仍可远程输入）、覆盖
   **会话级权限档**（`session.setPermission`，SessionMeta 数据，不动全局
   `agent.permissionMode`）、绑定**会话级项目**（`session.setProject`，复用 docs/06 §5.1
   会话级项目链；带项目新建时网页在 `session.create` 拿到新 `sessionId` 后先执行
   `session.setProject` 并等落盘回执，成功后才切入会话视图，失败则留在原处报错）、
   **管理项目与选择客户端文件夹**（`project.add` 登记已有或新建目录、`project.browse` 浏览
   客户端目录、`project.mkdir` 在客户端磁盘新建文件夹；项目清单变更不经 `config.update`
   白名单，而走这三条专用命令，仍受 `allowRemoteSession` 闸门约束；`project.list` 返回项
   扩展可选 `root` 供界面显示目录路径）、覆盖**会话级模型**（`session.setModel`，本轮：写会话文件
   `meta.llm = { providerId, model }`，`model` 为空串 = 清除覆盖回落全局，
   与全局 `llm.switch` 是两份数据 —— 详见 §6.3）。历史 center- 会话（客户端侧已存在、
   非本页签创建）的事件流对属主可见
   （服务器在 `sessionOwners` 未命中时回落到客户端登记表的属主）；
7. **历史回放（v0.2.4 起，仅 `center-` 会话）**：网页端打开某个远程会话时发
   `session.history` → 服务器按普通命令转发（授权 / 离线判定同其他命令）→ 客户端从
   SessionStore 读该会话的渲染层历史（`rendererHistory`，最近 200 条）经 `result` 回执
   带回 → 网页端映射进会话 items（助手消息按存储消息 id 对齐、用户消息按内容去重，
   与实时事件聚合同一套口径；可选 `requestId` 用于请求级工作折叠，旧客户端缺字段时按相邻
   助手消息回退）。**服务器不缓存任何会话内容**——历史只在回执里路过；
   `applyEvent` 对未见过的会话**补建空壳再应用**（不再丢弃），事件先于历史到达时
   按 id / 内容去重合并，历史条目排在实时条目之前；
8. **可见性变更的客户端同步（v0.2.4 起）**：`session.visibility` 在客户端落盘成功后，
   客户端主进程经 `chat:centerVisibilityChanged` 推送通道（docs/12 §6.3）通知 chat 渲染层
   重拉会话列表 —— 左栏立即按新可见性过滤，无需重启或手动刷新。

远程会话在客户端主界面左栏的历史里**默认可见**（`center-*` 前缀），用户可随时查看
甚至继续输入；Center 可按会话关闭可见性（§5 第 6 步 `session.visibility`，隐藏的会话
不出现在客户端左栏但仍可远程输入）。远程与本地对同一会话的写入顺序由客户端串行化
（AgentHost 的 `active` 槽本身按会话互斥，`E_BUSY` 是唯一交叉语义）。

### 5.1 传输活动登记（客户端本机口径）

三条传输路径（局域网直传 / Center 中转接收 / 上传到 Center）此前各报各的进度，
进度只活在各自函数的局部变量里 —— 没有任何跨模块的「在途传输」视图。
本轮把它们收敛到**同一份登记表**：`apps/desktop/src/main/center/transfer-activity.ts`。

| 路径 | 方向 / 通道 | 中断方式 | 落盘清理 |
| --- | --- | --- | --- |
| 局域网直传（`main/center/lan-transfer.ts`） | download / lan | 断掉上传连接（`req.destroy()`） | `finally` 删 `.part`、票据作废 |
| Center 中转接收（`main/center/deliver.ts`） | download / relay | `AbortController` → fetch 中断 | `finally` 删 `.part` |
| 上传到 Center（`main/center/ingest.ts`） | upload / relay | `AbortController` → fetch 中断 | 上传不落临时文件 |

- 登记表持有每个在途传输的 `abort` 回调；`cancel()` 先把状态落成 `cancelled` 再叫停，
  因此**取消 ≠ 失败**：路径层随后上报的失败不会把终态改写成 `failed`，
  用户看到的是「已取消」而不是「文件接收失败」。
- 被取消的传输**不写入账本**（只有成功才 append）。
- 上传路径此前**完全没有进度上报**，本轮补齐（`ingest.ts` 的计数 Transform）。
- 在途上限 16 条、终态条目上限 32 条、终态保留 60 秒（防失控常量，不做成设置项）。
- 账本（`<userData>/center-file-transfers.json`）只存**元数据**，
  `clear()` 清空的是账本，不删文件本体。

### 5.2 插件传输端口

登记表的读写经插件端口开放给插件（`ctx.transfer.*`，需 `transfer` 权限）：
`list` / `active` / `cancel` / `clear` / `prepare`，外加两个事件
`transfer.progress` / `transfer.completed`。完整口径见 docs/14 `4.2。

`prepare`（发起一次局域网接收）的票据**强制绑定「配置里的 Center 服务器 origin」** ——
插件拿不到「向任意站点开一个接收口」的能力；Center 未配置时直接拒绝，不创建票据、不起监听。

### 5.3 局域网入站放行（Windows 防火墙）

局域网直传监听的是**随机端口**（`server.listen(0, "0.0.0.0")`），端口不可预测，
防火墙只能**按程序**放行 —— 而 Windows 默认拦入站。
`apps/desktop/src/main/center/network-access.ts` 负责这件事：

| 项 | 口径 |
| --- | --- |
| 规则名 | `Aurora LAN Transfer`（ASCII 固定串） |
| 范围 | 入站 / 允许 / TCP / 仅本程序 / 专用或域网络 / 仅本地子网 |
| 触发 | app ready 后、以及 `center.allowFileTransfer` 由关→开时各申请一次 |
| 频次 | 每次应用运行最多一次提权尝试（用户拒绝后不反复弹） |
| 撤销 | 设置页「撤销放行」= 提权删规则 + 写撤销标记，此后不再自动申请 |
| 重新申请 | 设置页「重新申请」= 清掉撤销标记 + 重新提权建规则（用户显式发起，不受付权次数限制） |

两条容易踩的坑，代码里都显式处理了：

1. **不能只看规则名是否存在**：重装 / 换安装目录会让 exe 路径漂移，
   一条指向旧 exe 的规则挡不住当前进程 —— 必须比对 `Program` 路径，
   不一致就删旧规则重建。
2. **不能解析本地化文本**：`Get-NetFirewallRule` 的输出在中文系统上是中文，
   所以只读不变量属性（`Enabled` / `Direction` / `Action` / `Program`）。

提权用「脚本落盘 → `Start-Process -Verb RunAs` → 执行完删脚本」：
脚本正文只有规则定义与 exe 路径，**没有任何凭据**；提权后**重新查询确认**
（存在性 + 路径一致）才算成功，不靠子进程退出码判成败。
撤销标记写在 `<userData>/lan-network-access.json`（**不进配置 Schema**，不升 `CONFIG_VERSION`）。
卸载时由 NSIS 脚本（`build/installer.nsh`）删掉规则 ——
按程序放行的规则不该在程序卸载后还留在系统里。
## 6. 状态快照与远程配置

### 6.1 ClientStatus（连接后与每次相关变更时上报）

```ts
{ mode, version, platform,
  agent: { permissionMode, tools: { enabled, files, search, open, terminal } },
  center: { allowRemoteSession, allowRemoteConfig, allowFileTransfer,
            resumeJob?: boolean },                     // 阶段 03：受限远程续跑能力位（§6.6）；旧客户端缺省 = false
  llm: { activeProviderId, model, reasoningEffort },   // v0.2.3 起
  voice: { stt: boolean, tts: boolean },               // v0.3.2 起：本机语音能力位（§6.4）
  plugins?: ClientPluginInfo[] }                       // §6.5：已启用插件的侧栏面板目录（不含小组件）
```

`ClientHello.capabilities.resumeJob`（可选，旧客户端缺省 = 不支持）与 `ClientStatus.center.resumeJob`
同源：桌面客户端声明自己支持 `session.resumeJob`（§6.6）。服务器在 `hello` 占位快照里沿用这一个
能力位，网页端据此决定是否渲染「继续」按钮；旧客户端 / 旧网页都只看到原有状态，不崩溃。

`voice` 为**可选字段**（旧客户端不下发）：`stt` = 本机 STT 可用（`stt.enabled` + 激活
provider 的 `baseUrl`/`model` 齐全，同桌面端门控口径）；`tts` = 本机 TTS 可用。网页端据此
决定**是否渲染**麦克风 / 朗读按钮（未配置连按钮都不出现，不是 disabled）——字段缺失时
按钮不渲染（向后兼容旧客户端）。

能力位随**每一次** `status` 上行刷新：连接建立、`settings:changed`（改 STT/TTS 配置即触发）、
远程命令（`llm.switch` / `config.update` / `mode.switch`）之后都会重报。**重连不丢能力位**：
`hello` 派生的占位快照只带 capabilities、不含 `voice`，因此 `hub.registerClient` 在覆盖已存
快照时**沿用旧 `voice`**（新连接的第一条真 `status` 毫秒级到达即刷新）——否则每次重连都会把
带 voice 的完整快照换成"没有语音"，恰好在此刻新连上的网页页签会读到一个没有麦克风按钮的界面。
`plugins`（§6.5）同款沿用：重连瞬间网页侧栏的插件入口不会闪没。
⚠️ 排查「配置了语音但网页没有按钮」时按这个顺序看：① 本机设置页是否**启用**了 STT/TTS
（`enabled` + `active` 指向存在的 provider，TTS 还要 `voice` 齐全）——桌面端同款门控，
桌面没有按钮则网页也不会有；② 网页包是否与客户端同版本（语音 UI 自 v0.3.2 才有，
旧镜像 tag 部署的 Center 提供的整份前端根本没有这两个按钮，见 `deploy/README.md`）；
③ 用 `pnpm --filter @aurora/center verify:web:status` 打印服务器侧的 `ClientStatus.voice`。

### 6.2 远程配置白名单（客户端侧强制）

Center 的远程修改**不走** AI 的 `set_setting` 通道，也不受 `SETTINGS_READONLY_PREFIXES`
管辖（那条黑名单防的是 AI 自我提权；Center 是人操作的远端）。但客户端只接受
以下**显式白名单**（`main/center/remote-control.ts` 内的常量），其余一律拒绝：

| 允许的路径前缀 | 对应能力 |
|---|---|
| `modes.current` | 切换工作 / 课堂模式（`mode.switch` 命令同源；Code Mode 已于 v45 删除） |
| `agent.tools.enabled` | 电脑操控工具总开关 |
| `agent.tools.files.enabled` / `agent.tools.search.enabled` / `agent.tools.open.enabled` / `agent.tools.terminal.enabled` | 各子开关 |
| `agent.permissionMode` | ⚠️ **不允许** —— 远程改权限档位等于把确认闸门交给远端，白名单不含它 |

刻意**不包含**：凭据类（`llm/mcp/tts/stt/imagegen.providers`）、`agent.tools.terminal.allowPatterns`
（免确认模式，同 `set_setting` 的只读理由）、`projects`（切项目同时改权限边界与注入指令）、
`agent.loop` / `agent.snapshots`。白名单外的补丁**整条拒绝**（不部分应用），回执
`error: 'E_FORBIDDEN_PATH: <路径>'`。

`config.get` 回传**脱敏后**的完整配置（复用主进程 `redactSettings`，密文一律 `***`）。

### 6.3 远程会话管理与 LLM 切换（v0.2.3 专用命令）

通用补丁白名单**不适配**这组能力（`llm.providers.` 前缀会连带放行 `apiKeyEnc`，
`agent.permissionMode` 被明文禁止），因此走**专用命令**（协议见
`packages/shared/src/center/protocol.ts`），服务器只转发、不做白名单预检；授权、
离线判定与 `result` 回执同其他命令：

| 命令（web → server → client） | 语义与边界 |
|---|---|
| `session.list` | 枚举客户端的 `center-` 会话（`CenterSessionSummary[]`：标题 / 更新时间 / projectId / 权限覆盖 / 可见性 / 模型覆盖 `llm`） |
| `session.history`（v0.2.4） | 拉取某个 `center-` 会话的历史（`CenterSessionHistoryMessage[]`，`result.data` 携带；客户端只回 `center-` 前缀会话，最近 200 条）。条目含 `kind: 'message' \| 'ask'`：`ask` 是提问留痕（本轮，渲染成只读已结算卡）；普通消息可带 `requestId` 供请求级折叠。仅用于网页端打开会话时的回放，服务器不缓存 |
| `session.readImage`（v27） | 网页按 `{ sessionId, imageId }` 拉取助手消息图片区的一张图片。客户端从会话工具卡查 imageId、再次校验路径后返回 `{ dataUrl, name, mime }`；本地路径不离开客户端，服务器只转发不缓存 |
| `session.activate` | 让客户端主界面切到指定会话（经 `chat:remoteActivate` 推送通道驱动渲染层 `switchSession`；会话未落盘时客户端兜底创建） |
| `session.visibility` | 开关该会话在客户端左栏的可见性（`SessionMeta.centerVisible`，缺省可见；隐藏仍可远程输入）。落盘成功后客户端经 `chat:centerVisibilityChanged` 推送通知渲染层重拉会话列表（v0.2.4） |
| `session.setPermission` | **会话级权限档覆盖**（`SessionMeta.permissionMode`，生效于该会话的确认判定：会话覆盖 > 全局档）。不动全局 `agent.permissionMode`——全局档仍只能由用户在本机设置页调 |
| `session.setProject` | 会话绑定项目（复用 docs/06 §5.1 会话级项目链；`''` 清除；projectId 必须在客户端 `projects.list` 内） |
| `session.setModel`（本轮） | **会话级模型覆盖**（`SessionMeta.llm = { providerId, model }`，docs/06 §3：会话覆盖 > 全局 `llm.active`）。`model` 为空串 = 清除覆盖；providerId 缺省沿用全局激活 provider。与 `llm.switch` 是**两份数据**：后者改的是全局默认（所有未覆盖会话立刻跟随），本命令只作用于该会话 |
| `project.list` | 客户端项目选项（`CenterProjectOption[]`：`id / name` + 可选 `root`；会话管理与项目选择器用） |
| `project.add` | `{ name?, root, createDirectory? }`：把客户端本机目录登记进 `projects.list`。`createDirectory: true` 时先 `mkdir(recursive)` 创建目录，否则目录必须已存在且是目录；`root` 必须绝对路径，名称缺省取目录末段；同一解析路径（Windows 大小写不敏感）去重复用。`result.data` 返回登记后的 `CenterProjectOption`（含 `root`）。**只登记不生效**，不设全局当前项目；`projects` 仍不在 `config.update` 白名单里（这三条专用命令代替它） |
| `project.browse` | `{ path? }` 浏览客户端磁盘目录，返回 `CenterDirectoryListing`：`{ path, parent?, drives?, entries: [{ name, path }] }`。只列子目录（按名称排序，最多 500 条），不读文件内容；`path` 为空 / 省略时：Windows 列盘符（`drives`）并给当前工作目录作 `path` 回退浏览，其它平台回用户主目录。拒绝相对路径与 > 2048 字符路径；不存在 / 非目录 / 无权限分别回 `E_NOT_FOUND` / `E_NOT_DIRECTORY` / `E_FORBIDDEN_PATH` |
| `project.mkdir` | `{ parent, name }` 在客户端 `parent` 下新建名为 `name` 的子目录（不允许 `\ / :` 与 `.` / `..` 名，长度 ≤ 120）；父目录必须是已存在的目录，回执返回新目录完整路径 `{ path }`（重名不覆盖，直接复用已有同名目录并返回其路径）。供「新建项目」时顺手建项目文件夹，不会自动执行其中脚本 |
| `llm.switch` | 切客户端模型 / 思考等级：`providerId`（→ `llm.active`）、`model` / `reasoningEffort`（→ 激活 provider 的对应字段，经 `settings.mutate` 即时生效）。**绝不触碰** `apiKeyEnc` / `baseUrl`；可选项列表由网页端从 `config.get` 的脱敏配置取 |
| `automation.list` | 枚举客户端的自动化（`AutomationListResult`：`user` 自建 + `builtin` 内置），docs/13 §10 |
| `automation.catalog` | 组件目录（`AutomationCatalog`：触发器 7 类 + 操作组件 3 类的表单元数据，`available` 现取），供网页端渲染动态表单 |
| `automation.save` | 新建（`definition.id` 为空）/ 修改一份自建自动化；`result.data` 携带保存后的定义。校验与拒绝语义同 `automation_create` 工具（非法组件 / 参数回错误原因） |
| `automation.delete` | 删除自建自动化（内置 `builtin.` 前缀不可删，回错误原因） |
| `automation.run` | 手动触发一次；`result.data` 携带 `{ runId }`（Agent 模式即该次会话 id） |
| `automation.history` | 运行历史（`AutomationRun[]`，`triggeredAt` 倒序；可按 `automationId` / `mode` 过滤，`limit` 缺省 50 上限 200、`offset` 分页），服务器不缓存。记录自带详略层字段：`triggerDetail` / Agent 的 `toolCallCount` + `summary` / Normal 的 `steps[]`（docs/13 §7） |

会话管理范围**仅限 `center-` 前缀会话**：客户端本地会话对 Center 不可见、不可枚举、
不可切换。**唯一放宽**是 `auto-` 前缀的自动化会话，且只放行 `session.history` /
`session.readImage` 两条**只读**命令（网页按 `automation.history` 给的 `sessionId`
定点回放某一次运行；`session.list` 仍不列它，实时事件仍不转发它，docs/13 §12）。
自动化命令本身**不受该前缀限制**（它们操作的是自动化元数据，不是会话）；但同样受
客户端 `center.allowRemoteSession` 闸门与服务器侧属主 / 管理员鉴权约束。
**自动化定义与历史只存在客户端**（`<userData>/automations/*.json`），服务器零存储改动
—— 与 `session.history` 的「只转发不缓存」同一口径。

### 6.4 语音中转命令（v0.3.2）

浏览器直连 STT/TTS provider 会被 CORS 拦截，且 API Key 不能落浏览器；网页端的语音能力
**经桌面客户端中转**——客户端复用本机已配置的 provider（safeStorage 里的密钥），服务器
只转发命令与回执、零存储（与 `session.history` 同口径）：

| 命令（web → server → client） | 语义与边界 |
|---|---|
| `stt.transcribe` | 网页端录一段音频（webm/opus 或 mp4，`mime` 标明容器）以 base64 随命令上行，客户端调本机 STT service（`main/stt.ts`，协议与桌面端语音输入完全一致）转写，`result.data` 携带 `{ text }` |
| `tts.synthesize` | 网页端把一段文本送客户端 TTS service（`main/tts.ts`）合成，`result.data` 携带 `{ audioBase64, mimeType }`，网页端 blob 播放。自桌面 v43 起网页端**按块朗读**：清洗 + 截断 + 分块（06 §13.8）后每块发一条本命令、边播边预取，命令形状不变（hub / connector 零改动） |

- 门控：两条命令都受客户端 `center.allowRemoteSession` 闸门约束（同其他中转命令）；
  客户端本机未配置 STT / TTS 时回 `E_VOICE_NOT_CONFIGURED`，网页端按能力位
  （`ClientStatus.voice`，§6.1）**预先不渲染**按钮。
- 时效：STT / TTS 合成耗时可能超过网页端命令的默认 30s 超时，网页端对这两条命令
  的回执等待放宽到 **60s**。
- **已知限制**：网页端录音（`getUserMedia`）需要安全上下文——Center 以 `http://IP:端口`
  裸部署时语音输入不可用（需 HTTPS 反代或 localhost 访问）；朗读（TTS）不受此限。
  v0.3.5 起：点麦克风时若当前是**域名**入口（非 IP / localhost），网页自动切到同路径的
  `https://` 并提示；IP 直连则给出明确提示（浏览器硬限制，代码层无解）。
  另：朗读的 `audio.play()` 发生在合成回执之后，按「瞬态激活」判定自动播放的浏览器
  （Safari）在合成耗时超过激活窗口时可能拒绝播放——表现为「朗读失败」红条，属浏览器
  策略限制，不是链路故障。

### 6.5 插件侧栏面板镜像

桌面插件在 Center 登录后，**把本机已启用插件的侧栏面板镜像到 Center 网页**：工作台侧栏
出现「插件」分区（每个插件面板一条入口），内容经在线桌面客户端实时中继。**只镜像侧栏面板
（`contributes.panels`）**；桌面小组件与提示条小组件（`contributes.widgets`）永不上 Center。
不新增清单字段、不新增权限、不升 `CONFIG_VERSION`。

#### 发现（`ClientStatus.plugins`）

```ts
interface ClientPluginPanelInfo {
  id: string
  title: string
  icon?: string                  // 清单 icon（PLUGIN_PANEL_ICONS 内的名字）
  kind: 'schema' | 'page'
  entry?: string                 // 仅 page
}
interface ClientPluginInfo { id: string; name: string; version: string; panels: ClientPluginPanelInfo[] }
```

- 桌面侧纯函数 `buildPluginCatalog()`（`main/center/plugin-panels.ts`）只保留 **enabled**
  且**至少有一个侧栏面板**的插件，按 `id` 排序，最多 `CENTER_PLUGIN_CATALOG_LIMIT`（64）个。
- 仅在 `center.allowRemoteSession` 为真时上报（复用「允许 Center 远程操作本机」总闸）：
  闸门关闭 = 网页端没有任何插件入口。
- 重推时机：连接建立、`settings:changed`、`plugins:changed`（安装 / 卸载 / 启停 / 重载）。
  `hub.registerClient` 与 `voice` 同款：新连接的占位快照缺 `plugins` 时**沿用旧目录**，
  避免重连瞬间网页端入口集体消失。
- `plugins` 是可选字段：旧客户端不下发 → 网页端无入口（不报错）。

#### 中继协议

| 消息 | 方向 | 语义与边界 |
|---|---|---|
| `plugin.panelData` | web → server → client | 调用面板：声明式面板的 `refresh` / 按钮 method / 表单 values，页面型面板的任意 method（≤ 64 字符）。`params` / `values` 序列化后合计 ≤ **256 KB**；`result.data` 携带 `{ schema?, toast?, data? }` |
| `plugin.subscribe` / `plugin.unsubscribe` | web → server → client | 订阅 / 退订面板事件。服务器本地立即回执，按**网页连接 refcount** 记账：首次订阅才下发客户端，归零 / 网页断开才下发退订 |
| `plugin.event` | client → server → web | 客户端 `ctx.ui.panelEvent` 的推送（payload ≤ **64 KB**），只投给订阅了该面板且是该设备属主的网页连接 |

- **归属只认 owner**：插件内容属个人数据，`plugin.panelData` / `subscribe` / `event` 都要求
  `record.ownerUserId === 会话用户`，**管理员不跨用户放行**（与确认卡 / 提问卡的「属主 + 管理员」
  口径刻意不同）。非属主回 `E_FORBIDDEN`，设备不存在回 `E_CLIENT_NOT_FOUND`。
- **服务器预检**：目标 `pluginId/panelId` 必须出现在该客户端最近一次 `ClientStatus.plugins`
  目录里（无目录 = `E_UNSUPPORTED`，目录里没有 = `E_PANEL_NOT_FOUND`）；每连接每秒
  `CENTER_PLUGIN_CALL_PER_SECOND`（20）次调用上限（超出 `E_RATE_LIMITED`）；每连接订阅上限
  `CENTER_PLUGIN_SUBSCRIPTION_LIMIT`（64）；`plugin.panelData` 的 pending 超时
  `CENTER_PLUGIN_PENDING_TIMEOUT_MS`（20s）。
- **客户端闸门**：`plugin.panelData` 与订阅都受 `center.allowRemoteSession` 约束，关闭时回
  `E_REMOTE_DISABLED`；客户端再守一道 method 长度 / params / values 大小（旧服务器或伪造帧）。
- **结果校验**：声明式面板返回的 schema 过 `validatePanelSchema`，非法回
  `E_INVALID_SCHEMA: …`；整个回执序列化后 > `CENTER_PLUGIN_RESULT_MAX_BYTES`（512 KB）回
  `E_RESULT_TOO_LARGE`。客户端断开时清空本地订阅表，服务器重连后按现存订阅补发。
- 日志只记 `pluginId / panelId / method`，**不记 params / values / payload**。

#### 客户端调用链路

`main/plugins/panel-data.ts` 的 `readPluginPanelData()` 是**桌面 IPC 与 Center 中继的同一条
数据链路**：schema 面板返回静态 schema + `invokePanel` 结果（失败回落静态 schema），page
面板直接返回 `invokePanel` 结果。桌面 `plugins:panelData` IPC 行为不变（不允许页面型面板，
页面型仍走 `plugins:pageRpc`）；Center 中继以 `allowPage: true` 复用。
页面型面板的 `params` **原样直传**给 `invokePanel`（与桌面 `plugins:pageRpc` 同口径）；
`{ params, values }` 只是声明式面板的包装，页面型绝不能复用（否则页面传来的字段全部丢失）。

#### 网页端

- **侧栏**：`buildPluginNav()` 只收起**在线 + `ownerUserId === 当前用户`** 的设备的目录，
  按 `pluginId/panelId` 去重（多设备时页内切设备），同名面板加插件名前缀，最多 24 条。
  地址 `#/plugin?client=<id>&plugin=<id>&panel=<id>`；移动端仍只走抽屉，不塞底部导航。
- **声明式面板**：`PluginSchemaRenderer.vue` 与桌面同构（复制一份，节点分支与 `data-*` 口径
  一致），资源地址经 `resolveAsset` 指到 `/p/<pluginId>/<version>/<path>`；按钮
  `action.confirm` 走内置确认条后执行；`refresh` / `event` 语义与桌面 `PluginPanel.vue` 一致。
- **页面型面板**：`PluginPageFrame.vue` 用 `<iframe sandbox="allow-scripts">` 打开 `/p/` 资源，
  经 `postMessage` 桥（`CENTER_PLUGIN_PAGE_SOURCE` / `CENTER_PLUGIN_PAGE_HOST_SOURCE`）转发
  请求与 `plugin.event`；请求校验 `event.source === iframe.contentWindow`（`bye` 用每帧令牌
  归属），只允许本面板绑定的 `pluginId/panelId`，8 个在途 + 20 次/秒 + 25s 超时（高于服务器
  pending 20s，避免页面先报超时、写操作却已落地导致重复写入）。页面自行导航离开
  （`pagehide`）时桥上报 `bye`，父页断开中继并提示刷新，不把事件投给新文档；页面地址额外带
  一个每次挂载随机的 `__auroraBridge` 关联参数（桥内部用，页面可忽略）。
- **视图状态共享**：页面型面板读写插件自己的 `ui` 状态。Center 的切视图 / 切周会写回桌面
  同一份状态（**Center 允许改桌面视图**）；桌面已打开的面板在下次加载 / 收到插件事件后跟随。
  需要两端即时同步时由插件用 `ctx.ui.panelEvent` 推送，宿主不做通用回放。
- 网页 WS 重连后，打开中的面板视图重新订阅；`plugin.event` 由 `state/plugin-events.ts`
  小事件总线投给当前视图。

#### 页面资源托管（`/p/`）

- 页面型面板的资源**只能来自已发布到本 Center 的市场包**（桌面本地文件不能给网页用）：
  `GET|HEAD /p/<pluginId>/<version>/<path>`（公开，包本身可下载），路由必须排在 SPA 静态托管
  **之前**，否则 index.html 会吃掉。
- `plugins.readAsset()`：按版本找 zip、解压后按路径取文件；版本级 LRU（≤ 4 个版本 / 64 MB）；
  `normalizePluginPath` 防穿越；MIME 白名单（html / js / mjs / css / json / png / jpg / jpeg /
  webp / woff2，**不收 svg**）；非 HTML 资源加 `Cache-Control: public, max-age=31536000,
  immutable`，HTML 用 `no-cache`（桥注入随 Center 版本变）。
- HTML 响应注入 `window.auroraPlugin = { request(method, params), onEvent(fn) }`（
  `packages/center/src/plugin-page.ts`）并加 CSP：
  `default-src 'none'; script-src 'unsafe-inline' <host>; style-src 'unsafe-inline' <host>;
  img-src <host> data:; font-src <host> data:; connect-src 'none'; form-action 'none';
  base-uri 'none'; frame-ancestors <host>; sandbox allow-scripts`。
  `<host>` 取请求 `Host`（正则净化，非法回落 `localhost`）——sandbox iframe 是 **opaque
  origin**，CSP 里的 `'self'` 不可靠，所以显式列出。
- **版本必须已发布到本 Center**：iframe 打开前 HEAD 预检，未发布的版本明确提示
  「该版本未发布到本 Center」，不静默白屏；声明式面板不受影响。

#### 已知限制

- 小程序（`contributes.widgets`，桌面 / 提示条）**永不上 Center**；只镜像侧栏面板。
- 管理员看不到他人设备的插件面板（只认 owner）。
- 旧客户端不上报 `plugins` → 无入口；旧服务端不认识这些消息 → 忽略，均不报错。
- 每账号最多 24 条侧栏插件入口，超出截断。
- 页面型面板跑在 `sandbox="allow-scripts"` 的 opaque origin 里：没有 `localStorage` / cookie /
  IndexedDB，没有 `alert` / `confirm` / `showModal`、表单提交、弹窗、下载、Worker / 音视频；
  `connect-src 'none'`，脚本 / 样式只放行 Center Host 与内联。引用外部 CDN / 字体或自己
  `fetch`（含包内 JSON）的页面会缺功能。

### 6.6 受限远程续跑（阶段 03 T03.6）

阶段 04 的验收暂停复用任务卡与终态事件。`verification` 在网页显示为「验收未通过」，旧网页可读取任务上的文本原因。

远程会话里的长任务暂停后（`max-rounds` 或待核对 `needs-reconcile`，docs/06 §4.1.1），网页端原先只展示
`JobCard`。本能力允许**受限地**从 Center 网页续跑**已授权 `center-` 会话**里的暂停任务；它不是普通
`session.input` 的别名，也不能表达批准、工具参数或目标路径。

- **共同入口**：桌面 `apps/desktop/src/main/job-resume.ts` 是唯一续跑服务（`resumePausedJob`），本地
  `chat:resumeJob` IPC、远端 `session.resumeJob` 命令与重发请求都走它。服务先重查任务归属（`job.sessionId`
  必须等于请求 `sessionId`）、`paused` 状态、会话是否空闲与**未决操作**（副作用日志：存在 `started` 或
  `needs-reconcile` 步骤、日志缺失 / 损坏时一律拒绝，提示回桌面核对；网页不能代为确认步骤），再经同一个原子占用步骤（进程内
  按 `(sessionId, jobId)` 的 in-flight 占位表 + 再次检查）启动 `agent.send({ resumeJobId })`。仅一次启动，
  成功后回执带**新的** `agentRequestId`；并发点击（本地 IPC 与远端同时到达）只有一个成功，其余
  `E_BUSY`，不会产生第二次启动。原 job 的 `origin` 不被改写，`appendUserMessage = false` 与
  `E_JOB_STATE` / `E_BUSY` / `E_NO_MODEL` 语义不变。
- **权限与门控**：仅 `center.allowRemoteSession` 开启时接收；`session.resumeJob` 只接受 `center-` 前缀
  会话（其他会话回 `E_SESSION_NOT_FOUND`），且必须先通过服务器侧操作者 / 设备 / 会话属主绑定（与
  `session.input` 同款：客户端必须归当前网页用户或管理员，会话属主记账命中或回落到客户端登记属主），
  跨设备 / 跨会话的 `jobId` 由桌面侧任务归属校验兜底拒绝（`E_INVALID_ARGUMENT` / `E_NOT_FOUND`）。
  只允许 `status === 'paused'` 且非 `needs-reconcile` 的任务：待核对任务拒绝并提示「回桌面核对」。
- **能力协商**：`ClientHello.capabilities.resumeJob` 与 `ClientStatus.center.resumeJob` 为**可选**
  能力位，缺省 = 不支持（旧客户端 / 旧网页不崩溃、仍读原有状态）。服务器在 `hello` 占位快照沿用该位，
  网页端只有在「对端在线 + `resumeJob === true` + 任务 `paused` 且 `pendingReason !== 'needs-reconcile'`」
  时才显示「继续」按钮；无能力、断线、待核对或会话正在运行时提示回桌面处理。
- **重发与回执**：同一条网页 `requestId` 的重发（断线重连 / 重试）不会创建第二次执行：服务器按
  `(clientId, requestId, sessionId, jobId)` 回放已完成回执，桌面共用服务另按 `(requestId, sessionId, jobId)`
  缓存一次，两边都以 `replayed: true` 标明；桌面侧同一任务的 in-flight 占位也挡住并发。回执
  `result.data = { agentRequestId, sessionId, jobId, replayed? }`（`replayed: true` 表示来自重发缓存，
  `agentRequestId` 仍是首次启动的那个有效 id）。陈旧状态（`running` / 已完成 / 已中止）回
  `E_JOB_STATE`，陈旧缓存不返回新 id。
- **边界**：不新增设置项、不升 `CONFIG_VERSION`、不落盘远程续跑账本；协议只增不改，旧网页忽略未知
  `session.resumeJob` 消息，旧客户端忽略未知 `cmd`。桌面侧「待核对」任务只在本地核对卡处理，Center 不
  提供批准 / 参数 / 路径写入能力。实现与测试见 `apps/desktop/src/main/job-resume.ts`、
  `job-resume.test.ts`、`center/session-bridge.test.ts`、`center/connector.test.ts`、
  `packages/center/src/hub.test.ts` 与 `plans/agent-core-upgrade/artifacts/03/t036.md`。

## 7. 客户端配置（`center` 分组，v17 引入；当前版本见 08 §2）

Schema / 默认值 / 迁移见 docs/08 §1。要点：

- **固定地址（v47）**：`center.serverUrl` 的默认值与设置页展示都固定为 `CENTER_SERVER_URL`
  （当前为 `https://120.24.223.65/center`，见 `packages/shared/src/config/schema.ts`），设置页
  只有一段只读文本，**不提供服务器地址输入**。v50 只把精确匹配旧官方入口的值迁到新地址，
  自托管地址保持原样；在下一次保存或登录时规范到固定地址。
- **公网子路径**：`serverUrl` 可以带 pathname（如 `/center`）。HTTP、WS(S)、文件传输、
  插件市场、模型服务与更新源都必须从同一基址追加 Center 自己的相对路径，不能只取 origin。
  服务端用 `AURORA_CENTER_PUBLIC_BASE_URL` 统一生成动态返回地址，并把 pathname 注入 Web
  `index.html`；反向代理负责剥掉该前缀后转发到内部 `/api/*`，不修改前端 bundle 文本。
- **设备授权登录（v0.2.2 起，§4.3；v47 起是设置页唯一的登录路径）**：设置页「登录账户」按钮走
  `center:deviceLogin` IPC（带固定地址）→ 主进程 `POST /api/client/device/start` 并
  `shell.openExternal` 打开 Center 网页确认页 → 用户网页确认后轮询拿令牌，落库路径与账号登录
  共用 `persistCenterLogin`（`center:deviceLoginResult` 推送通道把最终结果回给设置页）。
  设置页不再提供 Center 账号 / 密码输入，也没有「密码登录」按钮。
- **账号登录（v0.2.1 起；仅兼容保留）**：`center:login` IPC 与 `POST /api/client/login`
  （出网走 `main/net.ts` 的 `netFetch`）仍在，但**设置页不再调用**，保留给旧链路 / 测试。
  成功后主进程落三件事 —— 令牌写入 `center.token`（凭据链路）、`center.account` 记住账号名
  （**非凭据**，仅展示）、`center.enabled = true`，连接器经 `settings:changed` 自动重连。
  `clientId` 为空时登录前先生成并持久化。密码只在登录请求里使用，**不落配置、不进日志**。
- **v47 官方模型默认开启**：`center.officialModels` 四类 `enabled` 默认 `true`；选模入口不在
  Center 页，而在 AI 模型（默认模型下拉官方分组）/ 语音 / 生图各自的模型管理页（§12.2、docs/08 §8）。
- `center.tokenEnc` 是**凭据路径**（safeStorage 密文）：`canonicalSecretPath` 把
  `center.token` / `center.tokenEnc` 规范到 `center.token`；`SettingsStore` 的
  `readSecretField` / `writeSecretField` / `toPersisted`、`canonicalSecretPath`，
  以及主进程 `redactSettings` 与 `redactKeys` 的 `SENSITIVE_KEY_PATTERN`（`tokenEnc`
  派生名）**同步修改** —— 漏改 writeSecretField = 凭据静默丢失，漏改 redact = 密文泄漏。
- `center.*` 整组进入 `SETTINGS_READONLY_PREFIXES`：AI 的 `set_setting` 一律拒绝。
  理由：连接目标是**数据外发通道**，AI 自行启用 / 改向或换账号登录，等于把本机数据发往
  任意服务器；启用与登录只能由用户在设置页操作（`center:login` 也不对 AI 开放）。
- 三个 `allow*` 开关是**客户端本地的最终闸门**：Center 发来的命令类别若被对应开关
  拒绝，客户端回 `result: { ok: false, error: 'E_REMOTE_DISABLED' }`，Center 端如实展示。
- **局域网放行不是配置项**：Windows 防火墙的入站放行规则由主进程按需申请（`5.3`），
  撤销标记落在 `<userData>/lan-network-access.json`，**不进 settings、不升 `CONFIG_VERSION`**。
  设置页「Aurora Center」页有独立的「局域网放行」区组，展示现状并提供「重新申请」/「撤销放行」。

## 8. Aurora Center Tools Kit（Agent 工具）

`packages/agent-core/src/tools/center.ts`，经 `CenterPort` 注入（内核不做网络与
Electron 任何操作）：

| 工具 | 入参 | sensitivity | 门控 |
|---|---|---|---|
| `center_status` | 无 | 无（只读） | `center.enabled` 且 `serverUrl` 非空才注册（未配置不注册，与 STT/TTS 同口径） |
| `center_send_file` | `path`（绝对路径）, `note?` | `'safe'`（v0.2.4 起直接发送，不逐次确认；闸门是 `center.enabled` / `allowFileTransfer` / `maxFileMb` 三层配置开关，均只读前缀 AI 改不动；服务器再按账号角色限额：普通 500 MB / 管理员 1 GB） | 同上 + `center.allowFileTransfer` |

- `center_status`：返回连接状态 / 服务器地址 / 本客户端在 Center 的展示名，供模型
  回答"你连着 Center 吗"。
- `center_send_file`：校验路径存在、大小 ≤ min(`center.maxFileMb`, 账号中转限额)
  （普通用户 500 MB / 管理员 1 GB；服务器另有同口径 413 兜底），经端口上传；返回
  `{ fileId, name, size, url }`。上传走 `CenterPort.sendFile`（主进程实现：
  `POST /api/ingest/files`），**不经 shell、不经代理配置**（v1 明确不支持代理）。
  **不逐次确认、直接发送（v0.2.4）**：v0.2.3 的外发类特例（`ALWAYS_CONFIRM_TOOLS`）已删除，
  工具 `sensitivity: 'safe'`，确认链路（含推 Center 网页端）不再经过它 —— 安全闸门是
  `center.enabled` / `center.allowFileTransfer` / `center.maxFileMb` 三层配置开关
  （均只读前缀，AI 改不动）；服务器再按账号角色限额（普通 500 MB / 管理员 1 GB），
  口径见 docs/06 §11.2。
- 注册位置与扩展工具七件套一致（`registerExtensionTools` 一侧），**不受
  `agent.tools.enabled` 门控**；文档口径见 docs/06 §11.6。

## 9. CLI（`aurora-center`）

```
aurora-center init    [--data <dir>] [--admin-user <名>] [--admin-password <密码>]
                      # 建数据目录 + 首个管理员；已存在则跳过并提示
aurora-center start   [--port <N>] [--host <0.0.0.0>] [--data <dir>]
                      # 未 init 时自动 init（管理员密码随机生成、打印一次）
aurora-center users   <add|list|passwd|remove> ...
aurora-center status  [--data <dir>]
aurora-center update  [--check] [--registry <npm 源>]
aurora-center version
```

- `update` 的口径（**如实**）：`--check` 查询 npm registry 的 latest 版本并比较；
  不带 `--check` 执行 `npm install -g @aurora/center@latest`（经 `child_process`，
  `--registry` 透传）。**没有**自替换二进制的黑魔法 —— 以 npm 为发布 / 更新通道，
  装不到 npm 的环境用 `git pull && pnpm install && pnpm build`（README 写明）。
- **`users` 的写命令需先停服**（`add` / `passwd` / `remove`；v0.2.9 起 CLI 会**拒绝执行**
  并提示，不再只有口头约定）：CLI 与运行中的服务器各自缓存整份 `users.json`，谁后写谁
  整文件覆盖 —— 服务器在跑时用 CLI 改密，改动会被服务器下一次落盘**静默回滚**（旧密码继续
  可用），CLI 建的户也可能覆盖掉服务器新注册的用户。判定依据是数据目录里的锁文件
  `server.lock`（服务器监听成功后创建、`close()` 时删除、每 15s 刷 mtime；崩溃残留的陈旧锁
  按 mtime 超过 60s 视为无服务器）。`users list` 只读，不受此限。
  ⚠️ 升级时 **CLI 与服务器要同版本上线**：旧版服务器不写这个锁文件，新版 CLI 会认不出
  "服务器正在运行"（表现为照旧直接改写 users.json）。
- 跨端：纯 Node ≥ 18，无原生依赖；`ws` 是唯一运行时依赖。
- **Docker 离线部署**：`packages/center/deploy/`（构建机 `pnpm deploy` 打自包含产物 →
  scp → `docker compose up -d --build`，服务器全程无需访问 npm）；步骤、更新与安全
  注意（纯 HTTP 明文风险、反代 / cloudflared 加 TLS）见 `packages/center/deploy/README.md`。
  公网子路径部署设置 `AURORA_CENTER_PUBLIC_BASE_URL=https://<host>/center`，容器只映射到
  回环地址，由同机反向代理提供 HTTPS 与 WebSocket Upgrade。
- **版本线与桌面端独立（2026-10-11 口径）**：Center 的版本号**只以 `packages/center/package.json`
  为准**（`aurora-center version`、握手 `welcome`、部署 `docker-compose.yml` 的
  `image: aurora-center:<ver>` tag 都跟着它），**不必与 Aurora 客户端版本相同**。
  Center 自身的更新 = 升 `packages/center/package.json` → 按 `deploy/README.md` §1 重新打包换装，
  **不创建 git tag、不上传 GitHub Releases、不动 root / apps/desktop 的版本号、不走
  `scripts/release.mjs`** —— docs/09 的「发布 tag / 发布双投」只约束桌面安装包发布；
  Center 0.9.7 起，管理员 GET `/api/admin/releases` 返回 `streamingUpload: true`，CLI 直传先检查该字段。
  上传和发布共用单请求互斥保护，冲突返回 409，清单最大 1 MiB。升级顺序与暂存流程见 docs/09 §10。
  往 Center 更新源传安装包（`--publish-center` / `releases publish`）属于桌面发布链路，与此无关。

## 10. Web UI（官网入口 + 登录后工作台）

- 技术栈：Vue 3 + vite + 原生 CSS（不引 UI 库）；动效使用 `motion-v`（底层
  `framer-motion/dom`，不引入 React），根组件以 `<MotionConfig reducedMotion="user">`
  尊重系统减少动效设置。hash 路由：`#/login`（登录 / 注册切换）、
  `#/`（未登录官网，登录后控制台）、`#/files`（文件管理）、`#/device`（设备授权确认页，未登录可访问）、
  `#/admin`（用户 / 全部客户端）、`#/automations`（自动化）、
  `#/plugin?client=&plugin=&panel=`（插件侧栏面板镜像，§6.5）。
- **未登录官网**：`#/` 与 `#/login` 共用公开壳。首屏直接给出产品定位、主下载按钮、
  “进入控制台”入口与真实控制台预览；后续依次是三个能力区、更新与安全区、下载区和页脚。
  官网只读公开 `/api/updates/current`，不连接 WebSocket、不读取客户端列表；展示当前版本号与
  更新说明（安全 Markdown 渲染）；未发布或接口失败时保持完整页面，下载按钮明确显示不可用，
  不再跳转 GitHub Releases。
- **登录后工作台**：左侧 224px 固定导航（品牌 / 期号 / 功能索引 / 设备在线数 / 控制台 /
  用量 / 自动化 / 市场 / 文件 / 管理 / 账号 / 退出），右侧是页面工作区。顶栏保留当前页标题、
  功能索引入口（`Ctrl/⌘+K`）、设备在线数与 WebSocket 状态；移动端收为菜单。主导航下方是
  **动态「插件」分区**（§6.5）：只列当前账号自有且在线设备的侧栏面板，每个面板一条入口，
  无条目时整块不渲染。`Ctrl/⌘+K` 或 `?` 打开命令面板，索引全部页面与能力入口。
- **控制台（保留三栏语义，重做层级）**：`设备列表(280px) | 会话流(1fr, 内容列 860px 中轴)
  | 控制面板(320px, 可收起，状态存 localStorage)`；待办栏常驻会话流上方。
  设备行、会话行、消息行使用 CSS containment 降低重排外溢；长消息流不再对整表启用逐条过渡。
- **视觉基调（编辑杂志风，2026-12 重设计）**：Center Web 保留共享 `theme.css` 的令牌名与
  暗浅驱动，但在自身 `style.css` 覆盖为「纸白 / 墨夜」双主题：衬线大标题（系统衬线回退，
  零字体下载）+ 无衬线正文、1px hairline 分栏、大留白、单一朱砂强调色（暗 `#d9633f` /
  浅 `#a63b27`）、2–4px 低圆角与账本式表格；纸面横线与极轻噪点由 `body::before/::after`
  固定层提供，**`--center-workspace` 保持纯色**（验收会比对 body 背景）。暗浅两档仍由
  `prefers-color-scheme` 驱动（**没有**独立主题开关）。
- **动效规范**：页面切换用 keyed `motion.div` 做 320ms 淡入上移；卡片 / 列表用 variants +
  stagger（仅前 8 项）；抽屉、浮层、命令面板用 `AnimatePresence` + spring；落地页用
  `whileInView` 滚动揭示；ECharts 自身 600ms 绘入。`prefers-reduced-motion` 下由
  `MotionConfig` 与共享 `--dur-*` 兜底；**不对断言文本 / 数字做滚动 tween**，
  不给验收关键节点设初始隐藏，不改变 drawer / composer flyout 的几何算法。
- **性能**：所有非首屏页面通过动态 `import()` 拆包；ECharts、管理端组件和 Markdown /
  Mermaid / KaTeX 不再进入官网首包。Center Web 明确回落到系统优先字体栈，避免首屏为
  中文字体下载约 24MB TTF；桌面端字体口径不变。列表行使用 CSS containment，
  并避免同时挂载多个页面。
- **开发态**：`pnpm --filter @aurora/center dev:web` 起 vite dev，`/api`（含它的 WebSocket）
  代理到本地 Center（默认 `http://127.0.0.1:8787`，`AURORA_CENTER_URL` 可改）。
  生产托管方式不变：服务器直接吐 `dist-web`。
- 会话渲染按 `messageId` 聚合 `text` 增量；助手正文与思考块走 **Markdown 渲染**
  （v0.3.2 起自写渲染器；**2026-10-02 起与桌面端共用同一份实现** ——
  `@aurora/shared/browser` 的 markdown 渲染器 + `md.css`，含表格 / 提示块 / 任务列表 /
  代码高亮 / 可点击外链，以及 P2 的 KaTeX 公式与 mermaid / echarts 图表（同一水合器，
  懒加载分包 + 按源码缓存 + 视口内才渲染）；HTML 转义 + scheme 白名单防 XSS；
  渲染结果按消息缓存，代码块复制按钮走容器事件委托；用户气泡保持纯文本）；
  正常完成的请求按 `requestId` 收成一个工作胶囊（摘要含步骤数与总用时，展开看思考 / 工具 /
  中间正文），最终结论和对话图片保持在胶囊外且图片位于结论之后；失败 / 取消 / 暂停保留过程；
  工具调用渲染为可折叠卡片；思考过程折叠块；
  任务清单（job）与子代理（subagent）各渲染为一张状态卡（子代理快照挂在 `task` 工具行
   **内部**展开看只读对话，与桌面端同构；快照带 `evidence` 时另显示可折叠的「子代理证据」，
   内含文件、关键结果、失败项及实际档位 / 模型，老快照不渲染该区）；**阶段 03 起暂停任务卡
   在对端声明 `center.resumeJob` 能力且任务可继续（非待核对）时显示「继续」按钮**（§6.6），
   无能力 / 断线 / 待核对 / 会话运行中只显示回桌面的提示；旧网页忽略新消息、仍读原有状态；
   `done` 结束 loading；
   `error` 红条；
  **待办栏**（v0.3.3）同时承接敏感工具确认卡（倒计时 + 批准 / 拒绝）与提问卡
  （header / 问题 / 选项单选多选 / 自由文本 + 提交 / 跳过，倒计时按 `expiresAt`）。
  **两张卡的面板位置**：桌面端确认卡与提问卡都是「会话内浮层卡 + 全局待办栏」两处；
  **提问卡（本轮起）**网页端对齐成两处：**该会话的流内**渲染完整可答卡（与会话里的消息同序），
  以及**未打开该会话时**顶部的待办栏条目（点进去跳到会话再答）—— 同一张卡不会同时出现两处，
  两处都答仍是先到先得。敏感工具确认卡**有意分叉**：网页端只有待办栏一条
  （浏览器里再叠一层浮层会挡住输入卡，而这条栏本来就在视线内）。
  两者共用同一份 state，行为完全一致。
  **提问卡结算（本轮）**：页面内作答走 `ask.resolve`；客户端本地先作答 / 超时 / 中止时
  服务器广播 `ask.settled`，网页端据此**立即收起卡片**（不再挂着倒计时等用户点了才报失效）。
  已结算的提问以**只读卡**留在会话流内（显示所选答案 / 未回答 / 已超时），
  刷新后随 `session.history` 的 `kind: 'ask'` 条目回来 —— 见 §5 第 4 步。
  ⚠️ 已过期/已结算的**只读灰态**只在流内的历史条目上出现（待办栏仍按 `remainingMs > 0`
  过滤掉，不显示灰态）。
- **视觉单源（v0.3.3 起）**：底层观感与桌面端**同一套令牌**——设计变量 / 暗浅主题 /
  `aurora-*` keyframes / 过渡预设 / 语义图标查表（`toolIcons` / `toolLabels`）/
  吸底状态机全部来自 `@aurora/shared/browser`（`theme.css` 与各纯函数模块），
  不再各自维护一份；Markdown 仍走共享渲染器与 `md.css`（§10 上一段）。
  有意分叉的只有**标记结构**（`.vue` 组件不跨端共享——shared 走 tsc 构建、不处理 SFC），
  因此两端组件的 `data-field` / `data-action` 命名保持同名（`chat.mic` /
  `chat.ask-user-card` / `chat.trace-live` / `chat.task-card` / `chat.todo-card` …），
  探针判据也就能逐条对齐。
  Center Web 只在自身 `style.css` 覆盖色板、字体栈与工作台壳层，不反向影响桌面端；
  `packages/shared/src/browser/**` 仍保持两端单源，重设计不改共享资产。
- **自动跟随滚动**：与桌面端同一套「吸底」语义（`stickToBottomCore`，v0.3.3 起
  是**同一份实现**而不是搬运版）——跟随状态只由真实用户输入（滚轮 / 拖动 / 翻页键）关闭，
  流式增量的 scroll 事件不关；250ms 意图窗口按之后的读数重判；非跟随态显示「回到最新」。
- **视觉与行为验收 harness（v0.3.3，`packages/center/verify/`）**：桌面端有
  `AURORA_CAPTURE` 那套 Electron 截图 + DOM 探针，网页端原先**没有任何"看得见它"的手段**。
  现在有 `pnpm --filter @aurora/center verify:web`：起**真实服务器子进程**（临时数据目录）
  + 一台**协议忠实的桩客户端**（`verify/stub-client.mjs`，负责脚本化地制造流式正文 / 工具三态 /
  子代理快照 / 确认卡 / 提问卡 / 文件上传）+ `puppeteer-core` 驱动的系统 Edge/Chrome，
  逐场景推进状态后**截图 + 读 DOM**，最后写 `report.json`（与 `capture.ts` 同一口径：
  每条含 `{ name, file, result, checked, ok }`，任何一条 `ok: false` → 退出码 2）。
  开关：`AURORA_CWEB_OUT`（输出目录，默认 `%TEMP%/aurora-cweb`）、`AURORA_CWEB_ONLY`
  （子串过滤；特殊值 `failed` = 只重跑上次失败的）、`AURORA_CWEB_THEME=dark|light`、
  `AURORA_CWEB_VIEWPORT=mobile`、`AURORA_CWEB_KEEP=1`（保留子服务器与数据目录排障）、
  `AURORA_CWEB_BROWSER`（指定浏览器；找不到浏览器时**明确 SKIP 并退出 0**）。
  覆盖 58 个场景定义 → **114 条断言**（56 个按暗/浅两档各跑一遍，`theme-dark` / `theme-light`
  两个固定档各一条）：官网首页（下载信息、真实控制台预览、无重型分包） /
  登录 / 设备授权 / 空态控制台 / 设备能力位芯片 /
  语音门控两态 / 建会话 / 用户气泡 / 流式光标 / Markdown 代码块与外链（含复制按钮回执）/
  轨迹折叠与阅读顺序（思考 → 工具行 → 正文）/ 思考块（220px 内滚 + 秒数）/ 工具三态与
  展开体实测高度（`--collapse-h` 与 `scrollHeight` 相差 ≤ 2px）/ 子代理卡与**只读**对话视图 /
  任务清单卡 / 历史回放 / 确认卡（会话内 + 批复命令）/ 提问卡（选项 / 自由文本 / 作答命令 /
  过期）/ **提问卡进会话流 + 客户端结算后切成只读**（`ask-in-stream`，本轮）/
  文件条与文件页 / **文件页「发送到客户端」发出 `file.send`**（本轮）/
  **网页选择文件发送（强制双模式）**：先选中转 / 局域网 → 中转 `POST /api/transfer/upload`
  → `POST /api/transfer/send`；局域网 `POST /api/transfer/prepare`（`mode: 'lan'`）→
  探测直传；失配不回落、直接显示原因，状态行显示通道与进度
  （`files-upload-from-browser` 固定走中转，另有一条移动端视口版 `files-upload-mobile`；
  `files-transfer-lan-failure` 钉住局域网失败必须报原因且不回落）/ 自动化 /
  管理员 / **官方模型配置卡**（`official-models`，v0.4.7：字段说明、拉取合并不替换、
  全开全关、行内空 / 重复 ID 校验、保存前拦截、能力页签状态与脏点） /
  **官方 TTS 三协议与语气指令 / 合成语言**（`official-tts`：语言列随协议显隐、
  字段保存后刷新回读） /
  自托管 Release 管理卡 / **Token 用量页**（总量卡 + 折线图画布 + 管理员筛选 +
  `usage` 场景新增的分页断言：一页 15 条、共 20 条 → 第 2 页 5 条、边界按钮禁用） /
  三个面板 / **会话行模型下拉发出 `session.setModel`**（`panel-session-model`，本轮）/
  **输入卡三浮层**（`composer-pickers`，2026-10-18：权限/模型/思考菜单**左缘贴各自触发按钮**、
  同宽、同一 `z-index`，互斥且都在卡上方；分别发出 `session.setPermission` / `session.setModel` /
  `llm.switch`）/ **粘贴图片**（`composer-paste`，2026-10-18：合成 `ClipboardEvent` + PNG →
  卡内缩略图 → 发送后 stub 收到 `session.input.attachments.length === 1` → 移除后消失）/
  **插件侧栏面板镜像**（`plugin-panel` / `plugin-page`，本轮，§6.5：侧栏「插件」分区两条入口 →
  声明式面板渲染 + 按钮操作回执 → 页面型面板 iframe 经 postMessage 桥拿到计数并响应刷新）/
  主题两档 / **Center 系统字体与不下载中文 TTF**（`font-system-performance`，本轮）/
  **`prefers-reduced-motion` 兜底把过渡压到 1ms**（`reduced-motion`，本轮）/
  移动端单栏抽屉 / 移动端工作台（底部导航、KPI 堆叠、管理表与**官方模型表**卡片化）。
  **夹具（v0.4.7）**：整轮开跑前起一个假上游（`/v1/models` + `/v1/chat/completions` 带 usage），
  给子服务器设临时 `AURORA_CENTER_SECRET`，配好 llm 能力后用桩机**自己的** client token 真调
  **20 次**网关灌出用量明细（不重新 `/api/client/login` —— 那会顶掉桩机的会话）；
  换主题前把这份配置复位，两档主题必须从同一个服务端状态起跑。
  另有一条诊断工具 `pnpm --filter @aurora/center verify:web:status --server <url> --user <名>
  --password <密码>`：以管理员身份连上 Center 打印每个客户端的 `ClientStatus`（含 `voice`
  能力位），用来区分「客户端没上报语音」与「网页是旧包」（见 §6.1 的排查顺序）。
- **会话管理面板（v0.2.3，§6.3）**：客户端面板内列出该客户端的 `center-` 会话
  （`session.list` 拉取），每项提供：切换查看（网页本地）、「在客户端打开」
  （`session.activate`）、可见性开关（`session.visibility`）、权限档下拉
  （`session.setPermission`，含「跟随全局」）、项目下拉（`session.setProject` +
  `project.list`）、**模型下拉**（`session.setModel`，选项 = 该会话生效 provider 的
  `modelList`，含「跟随全局」清除项；provider 的切换仍只在「模型」页签的全局默认上做）。
  同一面板的「模型」页签改的是**全局默认**（`llm.switch`），与这里的会话级覆盖是两份数据。
- **项目工作区与文件夹选择（本轮）**：控制台不再只靠右侧栏的项目下拉。
  - **左栏按项目组织远程会话**：选中在线且允许远程会话的设备后，左栏展示「项目」分区
    （`project.list` 带 `root`）与「未绑定项目」分区；每个项目行显示名称与根目录末段，
    组头 `+` 直接在该项目下新建远程会话（`session.create` 带 `projectId`），组内列出该项目
    最近的远程会话；未绑定项目的新会话放在「通用对话」入口。
  - **会话内项目芯片**：输入卡工具行新增「项目」芯片（与权限 / 模型 / 思考同一浮层规则），
    显示当前会话绑定的项目名或「未绑定项目」；浮层列出全部项目（含根目录路径）与
    「添加 / 选择项目文件夹…」，切换即 `session.setProject` 并刷新会话摘要。空态的新建入口
    旁同样提供项目选择器，可在创建前选定项目。
  - **添加 / 选择项目弹窗**：弹窗打开时调 `project.browse` 浏览**客户端电脑**的目录（浏览器
    无法直接打开被控机系统目录框）。支持盘符切换、返回上级、路径输入直达、目录过滤搜索、
    「新建文件夹」（`project.mkdir`）与「选择此文件夹」（已登记目录直接选中；未登记目录经
    `project.add` 追加进客户端 `projects.list`，可选 `createDirectory` 创建尚不存在的路径）。
    项目登记只追加 `projects.list`（完整子树 `settings.mutate`），不修改权限档、不碰
    `config.update` 白名单；桌面客户端已打开的设置 / 会话列表靠 `settings:changed` 与重拉同步。
    旧客户端没有这三条命令回执时，前端收到超时前若 `project.browse` 不可用，提示「客户端版本
    过旧，请升级 Aurora 客户端后再远程选择文件夹」，已有 `project.list` 项目仍可正常选择绑定。
- **全局待批复确认卡栏（v0.2.3）**：ConsoleView 顶部常驻，展示所有未过期的
  `confirm.request`，行内批准 / 拒绝；与会话视图内的卡先到先得。
  （v0.2.4 起只有 `center-` 会话来源的请求 —— 本地会话的 `center_send_file` 已改为
  直接发送，不再产生确认卡。）
- **Token 用量（v0.2.3）**：会话视图渲染 `usage` 事件（此前到达但被忽略）——
  最新轮 prompt/completion tokens、会话累计、占 contextWindow 比例
  （contextWindow 从 `config.get` 取）。
- **自动化视图（v0.2.5，`#/automations`）**：设备下拉选定客户端后列出其自动化 ——
  Agent Mode / Normal Mode / 内置三组卡片（名称 + 触发描述 + 启停开关 + 立即运行 +
  编辑 / 删除；内置无编辑删除、启停提示去客户端设置页）；「新建 / 编辑」弹层按
  `automation.catalog` 渲染动态字段（触发器 7 类 + 操作组件 3 类，`available: false`
  的组件不可选）；底部运行历史是**卡片化表格**（`ui-table--cards`，窄屏不再横向滚动）：
  时间 / 自动化（附触发上下文小字）/ 模式 / 状态 / 用时 / **结果**——结果列放派生摘要
  （Agent「N 步 · 结论首行」、Normal「N 步全部完成 / N 步 · M 步失败」）与失败原因，
  裸 `sessionId` 不再当正文显示；每页 20 条 +「加载更多」，可按自动化筛选。
  行内「看对话」/「看明细」打开**运行明细弹层**（`data-panel="automation-run-detail"`）：
  Agent 经 `session.history` 定点读那次运行的 `auto-` 会话（§6.3 的只读放宽）并复用
  `MessageStream` 渲染完整对话（轨迹折叠、工具卡、图片），Normal 列 `steps[]` 逐项结果。
  刷新为显式按钮 + 操作后重拉（桌面端的 `automation:changed` 推送不经 Center WS，
  网页端不做实时订阅）。
- 文件管理页：全部上传文件的表格（名称 / 来源客户端 / 大小 / 备注 / 上传与过期时间 /
  **来源**：客户端发送 or 网页上传），行内下载与删除，过期前 < 24h 显示倒计时。
  **「发送到客户端」**：行内选一台设备，把该暂存文件推给客户端落盘（§5 第 5 步；暂存文件
  已在 Center，固定走中转）。控制台的「发送文件」与文件页的「选择文件发送」共用两档选择器：
  文件页投递栏 `files.transfer-mode`、控制台头部 `console.transfer-mode`；中转显示账号额度
  （普通 500 MB / 管理员 1 GB），局域网显示「不限大小」；按
  `ClientStatus.center.allowFileTransfer` 门控渲染（不具备能力就不渲染按钮，与语音门控同口径）。
- **语音（v0.3.2，§6.4）**：composer 麦克风按钮（按 `ClientStatus.voice.stt` 门控，
  未配置连按钮都不渲染）录音 → `stt.transcribe` 中转识别 → 文本填入输入框；
  助手消息行内「朗读」按钮（按 `voice.tts` 门控）→ `tts.synthesize` 中转合成 → blob 播放。
  录音需安全上下文（HTTPS / localhost），见 §6.4 已知限制。
- **输入卡（2026-10-18）**：与桌面端同构 —— 缩略图条在**卡内顶部**，textarea，工具行四枚
  自绘芯片（权限 / 模型 / 思考；来源概念在网页端不单独暴露，模型菜单按 `provider · model`
  展平）。三枚芯片点开都是 `.composer-flyout`：底边同锚在输入卡上方、同宽、同外观，
  **左缘贴住各自触发按钮**（靠右时按卡右缘回退），且与桌面一样互斥打开；权限写会话级覆盖
  （`session.setPermission`）、模型写会话级覆盖
  （`session.setModel`，含「跟随全局」清除项）、思考写全局（`llm.switch`），门控分别是
  `allowRemoteSession` / `allowRemoteConfig`。粘贴图片走 §5 的上传 + `session.input` 附件链路
  （客户端能力位 `center.inputAttachments` 为真才提供），失败/超限只给一行可行动提示。
  窄屏下模型/思考只留图标 + 箭头，权限档位文案保留；极窄时工具行允许换行，发送键不被挤出。
  验收：`composer-pickers`（三浮层贴各自按钮/同宽/互斥 + 三条命令）、`composer-paste`
  （合成 `ClipboardEvent` 粘贴 PNG → 缩略图 → `session.input.attachments`）、
  `mobile-single-column` 扩展的输入卡几何断言。
- **移动端适配（v0.3.3 跟随三栏布局重做）**：≤ 720px 单栏——会话流占满，**设备列表与
  控制面板都变成覆盖式抽屉**（`grid-template-rows: minmax(0,1fr) auto`：主区吃剩余高度、
  底部标签栏按内容高），开会话后抽屉自动收起；表格横向滚动、触摸目标 ≥ `--hit-target`（40px）、
  safe-area 与 composer 16px 输入字号（规避 iOS 聚焦缩放）。
  ⚠️ 外层抽屉容器**不要**与子组件根节点共用类名（`.rail`）：Vue 会把父组件的 scope 属性
  一并加到子组件根节点上，于是「离屏抽屉」那套 `opacity: 0 / pointer-events: none` 也套到了
  内层列表上（打开抽屉也看不见内容，harness 的 `mobile-single-column` 实测抓到过）。
  现在外层叫 `.rail-drawer` / `.panel-drawer`，内层列表用 `data-panel="rail"` 标识。

## 11. 安全边界与非目标（v1）

- **没有端到端加密**：Center 可见全部远程会话明文 —— 与"管理员可见所有客户端"的
  产品语义一致，文档明示；敏感环境应自建 Center 于内网。账号登录的密码、客户端令牌与
  文件正文不会由 Center 应用层再加密，公网部署必须置于 TLS 反代之后，容器只监听回环地址；
  客户端配置填 `https://<host>/<可选前缀>`。
- **限速是"防穷举 / 防批量"级别，不是 DDoS 防护**（v0.2.9）：认证端点的计数器在进程内存里、
  按**源 IP** 计。直连默认不信任 `x-forwarded-for`；可信同机反代部署显式开启
  `AURORA_CENTER_TRUST_PROXY=1` 后取代理给出的首个客户端地址。分布式源 IP / 代理池仍可绕过；
  它挡的是单点暴力破解与批量建号，且限速状态**不跨重启保留**。
- **clientId 是设备标识，不可外泄**：知道他人 clientId 的账号无法用账号登录或设备授权抢注
  （`/api/client/login` 与 `device/authorize` 对"clientId 已绑定其他账号的有效令牌"返回
  409 `E_CLIENT_BOUND`，同属主重登放行），但泄露仍有社工与骚扰面。
- **没有 OS 级沙箱增益**：远程会话里 Agent 的能力与本地完全相同（三档权限、项目根
  边界照常生效于客户端本机）。远程发起的会话中确认卡会同时弹在**客户端本机**并推送
  **网页端**（v0.2.2 起，§5 第 4 步）：两条通道先到先得，任何一边批准即放行、拒绝即拦下，
  `proactive.resolve` 对已结算的 confirmId 幂等 —— 远程批准不绕过任何本地闸门，只是
  把"问用户"的界面延伸到了网页。本地会话仅 `center_send_file` 的确认卡推网页端
  （v0.2.3，§5 第 4 步）——它是数据出域动作，属主应可见；本地会话的其余活动不推。
- **会话级权限覆盖不等于远程改全局档**（v0.2.3，§6.3）：Center 能为**单个 `center-`
  会话**覆盖权限档（`session.setPermission`），全局 `agent.permissionMode` 仍只能由
  用户在本机设置页调整。会话覆盖存于客户端会话文件（SessionMeta），属会话数据，
  不进 CONFIG_VERSION；放开它的理由与 §6.2 的禁令不矛盾——禁令防的是"远程一把
  改掉所有会话的闸门"，会话级覆盖的作用面被限制在 Center 自己创建 / 可见的远程会话上。
- Center 不存储会话历史（只转发事件流）；文件暂存 24h 自动删除，网页端也可手动删除。
- **插件侧栏面板只认设备属主**（§6.5）：管理员不跨用户查看 / 操作他人插件面板（插件内容
  属个人数据）；**小组件（桌面 / 提示条）永不上 Center**；页面型面板只从**已发布到本 Center
  的市场 zip** 提供、跑在 opaque-origin 的 `sandbox="allow-scripts"` iframe 里（无 Node、
  无父页访问、`connect-src 'none'`）；调用 / 事件 / 订阅都有大小、速率与数量上限，
  日志只记 `pluginId / panelId / method`，不记 payload；插件侧仍有清单声明校验、权限与
  10s RPC 超时。
- 客户端一次只连一个 Center；`clientId` 本机生成、持久化于配置（非凭据）。

## 12. 官方模型网关（v31）

Center 可为登录客户端提供语言模型、生图、TTS 与 STT 四类官方能力。每类只有一个上游，
但可开放多个模型；管理员才能配置 Base URL、协议与 API Key。

### 12.1 数据与密钥

`model-services.json` 保存每类能力的 `{ enabled, type, baseUrl, models, defaultModel }`，
其中模型条目包含该能力需要的参数：

- LLM：`reasoningEffort` / `contextWindow` / `vision`；
- imagegen：`size`；
- TTS：`voice` / `speed` / `format` / `instructions`（语气指令，≤1000 字符）/ `language`
  （合成语言短码，含 `auto`）；
- STT：`language`（识别语言；与 TTS 的 `language` 同名不同义，条目各归属单一能力）。

上游 API Key 以 `AURORA_CENTER_SECRET` 经 HKDF 派生 AES-256-GCM 密钥后落盘。主密钥缺失、
轮换导致旧密文无法解密时，Center 仍可启动，但对应能力视为未配置并在管理页显示原因；
接口只回传 `apiKeySet`，绝不回传密文或明文。

### 12.2 客户端目录与网关

`GET /api/client/model-services/catalog` 只接受客户端令牌，返回已启用且已开放的模型，
不返回上游 Base URL、API Key 或未开放模型。

网关按**请求体里的 `model`** 校验是否开放，因此同一能力可以在多个开放模型之间逐请求切换；
客户端侧的选模（`center.officialModels.<cap>.model`）在主进程构造官方请求时生效——
读时把所选模型与该条目的参数覆写进 `center-*` 镜像 Provider 副本（目录同步落盘的镜像
始终是 defaultModel），解析链「选中项 → defaultModel → 首个」，目录缺席时不覆写（口径见 08 §8）。
**v47 起四类官方模型的 `enabled` 默认 `true`**（迁移 `v46 → v47` 对存量配置置真、保留已选
`model`）；**Center 设置页不再提供官方模型开关**，选模入口并入各模型管理页：语言模型走
「AI 模型」页默认模型下拉的官方分组，TTS / STT / 生图走各自列表里的**只读官方行**
（选中即写 `center.officialModels.<cap>.model` 与 `enabled: true`）。
**语言模型是例外（2026-10-24）**：官方能力不再抢 `llm.active`；只有 `llm.active`
指向 `center-llm` 时才构造官方请求，并用同一解析链取选中模型。用户在 AI 模型页选了本机
模型后请求走本机（官方选择保留，仍可作会话级来源）；v47 起不再有 Center 页开关需要关闭。
会话级覆盖到官方时按覆盖里的显式 `model` 校验，模型不在目录则回落全局档。
客户端在与 Center 保持连接时每 **30s** 轻量重拉一次目录（`refreshIfStale`），管理员在线修改
协议 / 模型 / 开放位后最迟半分钟同步到已连接的客户端；断线重连与启动仍会立即拉取。

`/api/model-gateway/*` 接受客户端令牌并按其绑定 `clientId` 鉴权，覆盖：
```
POST /api/model-gateway/llm/chat/completions
POST /api/model-gateway/llm/responses
GET  /api/model-gateway/llm/models
POST /api/model-gateway/imagegen/images/generations
POST /api/model-gateway/tts/audio/speech
POST /api/model-gateway/tts/api/v1/services/aigc/multimodal-generation/generation
POST /api/model-gateway/tts/api/v1/services/audio/tts/SpeechSynthesizer
POST /api/model-gateway/stt/audio/transcriptions
POST /api/model-gateway/stt/api/v1/services/aigc/multimodal-generation/generation
```

网关保留上游协议、流式 SSE、工具调用与错误状态；DashScope TTS 返回的临时音频地址改写为
Center 短期签名代理地址，客户端不直接访问上游。网关不持久化提示词、回复、图片或音频。

上游超时按**阶段**计算：建连 / 首个响应头最多 120s；拿到数据后改为**空闲**计时（每收到一片
重置、同样 120s），**没有总时长上限** —— 否则推理模型正常输出超过两分钟会被拦腰掐断，
客户端只看到「网络异常」。空闲超时、上游中途断流时，已发出的响应头无法回收，网关会关闭
客户端连接（客户端表现为流中断并保留已产出的正文）。

### 12.3 Token 用量

只有语言模型响应里**真实返回**的 usage 才记账，不按字符估算。明细落在
`usage/YYYY-MM-DD.ndjson`，保留 180 天；终身累计按用户、客户端、模型保存在摘要文件中。
`GET /api/usage` 对普通用户强制限定为本人，管理员可按用户 / 设备 / 模型 / 日期筛选。
网页端 `#/usage` 展示终身总量、默认最近 30 天折线图与最近请求值。

**明细分页（v0.4.7）**：区间内的明细可能有几千条，接口按 `limit`（夹到 1..500，默认 100）与
`offset`（夹到 ≥0，默认 0）切片，并在响应里回 `recentTotal`（过滤后的明细总数，与分页无关）。
`totals` / `daily` / `lifetime` 永远按**全量**算，翻页不会改变 KPI 与折线图。
网页端「最近请求」固定每页 15 条（`limit=15` + `offset=(页-1)*15`），页码由 `recentTotal` 推出；
筛选条件变化回第 1 页，目标页越界（区间缩小 / 明细被清理）自动夹回末页并重取一次。

### 12.4 管理端官方模型配置（网页）

`#/admin` 的官方模型卡按四类能力各一份草稿（页签切换不丢），保存一次只提交**当前能力**
（服务端同样一次一个能力、非法配置整条拒绝）。三条界面口径：

- **API Key 只写不回显**：显示状态来自 `apiKeySet`，`清除` 走 `apiKey: null` 才清空（空串 = 不动）；
  服务端因主密钥缺失 / 轮换解不开而无法解密时，`adminConfig()` 返回的 `error` 会在卡上以警示条展示。
- **「拉取模型」是合并而不是替换**：既有条目（含开放位与能力参数）原样保留，上游新增的 id
  追加并**默认未开放**（一次拉回上百个模型不该自动对客户端开放）；手写「新增模型」默认开放。
- **模型表有列名与行内校验**：空 / 重复的模型 ID 当场标红并拦住保存；未开放的行弱化显示；
  窄屏（≤720px）走全局 `.ui-table--cards` 卡片化（`td[data-label]` 提供字段名）。
- **TTS 三协议与字段显隐（对齐客户端 v43）**：协议为 `openai-compat` / `dashscope` /
  `dashscope-audio`；模型表新增「语气指令」「合成语言」两列。语言列只在 dashscope 系协议可编辑
  （OpenAI 兼容没有该参数），语速列在 `dashscope` 下禁用（该协议不发语速），
  `dashscope-audio` 全部可用（语速按客户端口径夹到 0.5–2.0）。字段随目录下发到客户端
  `center-tts` 镜像，由客户端按协议写入请求体。

前端的保存前校验只是服务端规则的提前版，服务端报错原文照旧展示。

## 13. Center 自托管客户端更新

见 [09 §10](./09-packaging-release.md)。管理网页新增 Release 卡：当前版本、文件状态、
更新说明、上传、校验与发布；公开路由提供 `latest.yml`、`/current` 与已登记资产。
上传与发布接口仅管理员可用。
**每次桌面安装包发布都必须把同一份 installer / blockmap / `latest.yml` 同时上传 GitHub
Releases 与本 Center**；Center 未更新的版本即使 GitHub 已发布，也不得视为发布完成。

## 14. 插件市场（v36）

**数据**：`<dataDir>/plugins/index.json`、`files/<id>/<version>/<id>-<version>.aurora-plugin`、
`icons/<id>.png`、`.staging/`。上传先 staging（解压校验清单 / 路径 / 大小 / 压缩比 + SHA-256），
publish 才原子切换 index；同版本不可覆盖，删除当前版本后 `latestVersion` 回落。

**公开路由**（无需登录，放在 web-session 门禁之前）：

- `GET /api/plugins?q=&page=&limit=&sort=updated|downloads`（limit ≤ 50）
- `GET /api/plugins/:id`
- `GET /api/plugins/:id/download?version=`（`X-Checksum-Sha256` + `Content-Disposition`）
- `GET /api/plugins/:id/icon`
- `GET|HEAD /p/:id/:version/<path>`（**页面型插件面板的静态资源**，§6.5：从市场 zip 直出，
  路径穿越防护 + MIME 白名单 + 版本级 LRU；HTML 注入 postMessage 桥并加 CSP）

**管理员路由**（`role === 'admin'`）：

- `GET /api/admin/plugins`
- `POST /api/admin/plugins/upload`（原始 zip，≤ 20 MB；返回 `token` 与解析出的 id / 版本 / sha256）
- `POST /api/admin/plugins/publish`（`{ token, changelog? }`）
- `DELETE /api/admin/plugins/:id/:version`
- `POST /api/admin/plugins/:id/icon`（PNG ≤ 256 KB）

**CLI**：

```
aurora-center plugins list      --server <url> --user <名> [--password <密码>]
aurora-center plugins publish   --server <url> --user <名> [--dir <插件目录>] [--changelog <说明>]
aurora-center plugins unpublish --server <url> --user <名> --id <插件 id> --version <版本>
```

**Web UI**：公开 `#/marketplace`（搜索 / 卡片 / 下载；未登录也可访问）；管理员 `#/pluginsAdmin`
（上传 → 确认发布 → 版本列表 / 撤回）。登录后工作台侧栏新增「插件市场」「插件管理」入口。

**桌面客户端**：`PluginMarketplaceClient` 读取 `center.serverUrl`（公开列表无需令牌），
下载后校验大小与 SHA-256，再交给 `PluginManager.install`（来源 `marketplace`）；
校验失败不落任何安装状态。`plugins:checkUpdates` 返回有更新的插件。

**与 Center 面板镜像的关系**（§6.5）：声明式面板由网页端直接渲染（内容经客户端中继），
不依赖市场包；**页面型面板的静态资源只从市场包取** —— 桌面本机的插件文件不能给网页用，
所以该版本必须**已发布到本 Center**，否则面板明确提示「该版本未发布到本 Center」。

## 15. 鸿蒙遥控台接入（0.7.0）

鸿蒙原生 App 承担**网页端角色**：在手机上遥控 PC 上的 Aurora。它消费的是 §4.2 的
「网页 ⇄ 服务器」协议面（REST + `/api/ws`），**设备侧协议（§4.1）与 Windows 客户端零改动**。
远程会话 / 确认提问 / 文件 / 语音中转 / 自动化 / 插件面板全部复用既有命令与事件，
本节只定义「移动运行环境适配层」的新增接口。设计提案见 `docs/proposals/harmony-center-client.md`。

### 15.1 持久会话与令牌轮换

网页会话原先只存内存（7 天 TTL，重启全失效）——浏览器可接受，App 不可接受。
登录接口 **additive** 扩展（不带新字段 = 行为完全不变）：

```
POST /api/auth/login   { username, password, persistent?: true, deviceName?, client?: 'harmony' }
  → { token, user, expiresAt?, persistent? }     persistent=true 时落 sessions.json，TTL 90 天
POST /api/auth/refresh （Bearer，仅持久会话）{}
  → { token, user, expiresAt, persistent: true } 轮换：旧令牌立即失效、TTL 重置；
    临时会话调用回 400 E_NOT_PERSISTENT；限速 60 次/分钟/IP（AUTH_RATE_LIMITS.refresh）
POST /api/auth/logout  （Bearer）{}
  → { ok: true }                                 服务端删会话（内存或持久）+ 级联删除该会话的推送登记
```

- 持久会话只存 SHA-256 哈希（同客户端令牌口径），明文只在 login / refresh 响应出现一次；
  每用户上限 **10** 条，超限淘汰最旧；`verifyWebSession` 先查内存再查持久缓存。
- App 每次启动且剩余有效期 < 7 天时调 refresh；**服务器重启后持久会话仍有效**。
- 管理端：`GET /api/admin/sessions?userId=`（回包不含哈希）、`DELETE /api/admin/sessions/:id`
  （吊销并级联清推送登记）。删除用户（既有 `DELETE /api/users/:id`）同样级联清其推送登记。

### 15.2 推送登记与通知偏好

```
POST /api/push/register     （网页会话）{ platform: 'harmony', token, deviceName?, appVersion? }
  → { ok: true, id }        按 (userId, token) upsert；绑定登记时的会话 id（refresh 不丢登记）；
                            push token 加密落盘；每用户 ≤ 10 台；通道未配置回 503 E_PUSH_UNAVAILABLE
POST /api/push/unregister   （网页会话）{ token } → { ok: true }（幂等）
GET  /api/me/notification-prefs （网页会话）→ { confirm, ask, file, sessionDone }
PUT  /api/me/notification-prefs （网页会话，部分字段）→ 合并后的完整偏好
```

App 每次启动调 `pushService.getToken()` 并比对上报（token 在卸载重装 / 恢复出厂后会变，
华为官方口径）；登出走 logout 级联，无需单独 unregister。

### 15.3 推送投递（服务器内部行为）

通道 = 华为 Push Kit **v3**（HarmonyOS NEXT 只认 v3；v1/v2 推不到 NEXT 设备）：
`POST https://push-api.cloud.huawei.com/v3/{projectId}/messages:send`，请求头
`push-type: 0` + **服务账号 JWT 直接作 Bearer**（NEXT 不支持 OAuth2 client_credentials；
claims `kid/iss/aud/exp`，aud 固定 `https://oauth-login.cloud.huawei.com/oauth2/v3/token`，
有效期 ≤ 1h 缓存复用；签名算法 RS256/PS256 可配，官方文档与社区实测口径不一，联调定案）。

**触发点与路由**（hub 内 additive 钩子，收方集合与既有 WS 路由同款）：

| 触发 | 偏好键 | 收方 | TTL（pushOptions.ttl） | collapseKey 分组 |
|---|---|---|---|---|
| `confirm.request` | `confirm` | 属主 + 管理员 | 60s 窗口剩余 | 1 |
| `ask.request` | `ask` | 属主 + 管理员 | 180s 窗口剩余 | 2 |
| `file.received` | `file` | 属主 + 管理员 | 1h | 3 |
| `session.event` 的 `done` | `sessionDone`（默认关） | **仅会话创建者** | 1h | 4 |
| `session.event` 的 `error` | `sessionDone`（默认关） | **仅会话创建者** | 1h | 5 |

规则：
- **在线抑制**：收方用户此刻有 `clientKind='harmony'` 的活 WS 连接 → 不发推送（WS 已直投）；
  PC 网页在线**不抑制**手机推送。每用户每事件至多一条；每用户推送限速 30 条/分钟（超出丢弃记 warn）。
- **载荷最小化**：`clickAction: { actionType: 0, data }`，data 只带路由字段
  （`kind / clientId / sessionId / requestId|confirmId|fileId / expiresAt`，≤ 1024 字节，
  经 Want.parameters 透传给 App）；**绝不带**会话正文、工具入参、提问选项、文件内容。
  标题 / 正文是固定文案 + 设备名。
- 回执 `code=80300007`（token 无效）→ 按 `msg.illegalTokens` 剔除登记；其余错误只记日志
  （`userId / kind / code`，不记 token 全文）。发送失败不重试、不影响 WS 主链路。
- **通道未配置**（`push-config.json` 缺 / `enabled=false` / 主密钥缺失解不开私钥）→
  服务器照常运行，register 回 503，notify 静默 no-op —— 与官方模型能力同一降级口径。
- `pushOptions.testMessage=true`（配置项）用于联调：单项目 1000 条上限、每次 ≤ 10 token。

**产品约束（如实）**：Push Kit 发送凭据绑定 App 的 AGC 项目 —— 官方 App 的服务账号密钥
不能分发给自托管 Center。推送默认只在**官方 Center** 开箱即用；自托管要推送需自有 AGC
项目 + 自签 App 变体，否则 App 自动降级为「前台实时、后台无通知」。

### 15.4 待办快照与连接标识

```
GET /api/pending?clientId=<可选> （网页会话）
  → { confirms: [{ clientId, sessionId, request }], asks: [{ clientId, sessionId, request }] }
```

- 只回未过期项（确认卡 60s / 提问卡 180s），属主 + 管理员口径同 `buildClientInfos`；
  带 `clientId` 时校验可见性（不存在 404 / 非本人 403）；总量上限 100 条。
- hub 新增 `pendingConfirms` 登记（`confirm.request` 入表、按 `expiresAt` 清扫）；
  **网页端「确认卡不回放」的既有行为不变** —— 快照只供 App 冷启动对账（推送唤醒时进程是冷的）。
- 提问直接读既有 `pendingAsks`。

WS 协议 additive 首帧（连接后可选发送；旧网页不发 = 缺省 `'web'`，旧服务器按未知 type 忽略）：

```
{ type: 'web.hello', client: 'harmony', appVersion?: string }
```

hub 据此把该连接标记为 `clientKind='harmony'`，供 §15.3 的在线抑制判定。

### 15.5 REST 快捷批复（通知栏动作）

与 WS `confirm.resolve` / `ask.resolve` **同授权、同转发链、同回执超时**（15s），
客户端本地确认链先到先得（`proactive.resolve` / `AskUserService.resolve` 幂等）：

```
POST /api/confirm/resolve （网页会话）{ clientId, confirmId, approved }
POST /api/ask/resolve     （网页会话）{ clientId, sessionId, requestId, answers?, skipped?, answersByQuestion? }
  → 200 { ok: true, data? }
  错误映射：E_FORBIDDEN→403 / E_CLIENT_NOT_FOUND→404 / E_CLIENT_OFFLINE→503 /
           E_CLIENT_TIMEOUT→504 / ask 已结算（data.settled=false）→409 E_ALREADY_SETTLED /
           其余→502
```

实现上 hub 暴露 `runRestCommand`：挂一条**临时网页连接**走 `handleWebMessage` 既有管道，
回执捕获后立即摘除 —— 授权 / 离线 / 超时 / pending 配对全部复用，不另写一套。

### 15.6 管理端推送配置

```
GET /api/admin/push （管理员）→ { enabled, projectId, keyId, subAccount, category, algorithm,
                                 testMessage, keySet, error? }
PUT /api/admin/push （管理员）{ enabled?, projectId?, keyId?, subAccount?, category?,
                               algorithm?, testMessage?, privateKey?: string|null }
  → 同上视图；privateKey null=清除、空串/缺省=不动（同官方模型 apiKey 口径）；非法整条拒绝
```

`category` 必填（华为消息分类，需在 AGC 申请**自分类权益**，否则按营销消息限流）；
`keySet` 只标记不回显；主密钥缺失 / 轮换解不开时 `error` 如实返回。

### 15.7 安全边界（与 §11 对齐）

- 持久会话是新的长效凭据面：只存哈希、轮换即吊销旧令牌、每用户上限、管理员可吊销、
  登出 / 删户级联清推送 —— 护栏不低于客户端令牌。
- 推送不扩大数据可见面：载荷只有路由字段；内容仍走既有属主 / 管理员鉴权的 WS / REST。
- REST 快捷批复不绕过任何闸门；`center.allow*` 客户端本地闸门照常生效。
- 公网部署必须 TLS（App 发布包按应用市场审核口径强制 HTTPS；内网明文直连只进调试包）。
- 鸿蒙 NEXT 推送数据处理地固定为中国（华为官方口径），海外用户需知情。

### 15.8 文件传输 REST API（0.9.0）

App 与网页共用同一套文件互传接口（§1 / §5），认证为**网页会话**（`Authorization: Bearer`，
持久会话亦可）。接口只做文件传输的「协商 / 上传 / 下发 / 下载」，不缓存内容；授权、限额、
离线判定与 WS 命令同源（`hub.runRestCommand` 复用 `handleWebMessage` 管道）。

```
GET /api/transfer/limits                  （网页会话）
  → { role: 'user'|'admin', relayMaxBytes: 524288000 | 1073741824, lanMaxBytes: null }

POST /api/transfer/prepare                （网页会话）
  { clientId, name, size, mode: 'relay'|'lan', origin? }
  → relay: { mode: 'relay', maxBytes, uploadUrl: '/api/transfer/upload?clientId=…' }
  → lan:   { mode: 'lan', urls: ['http://10.x.x.x:port/receive', …], token, maxBytes: null }
  错误：404 E_CLIENT_NOT_FOUND / 403 E_FORBIDDEN / 503 E_CLIENT_OFFLINE /
        409 E_REMOTE_DISABLED / 501 E_UNSUPPORTED / 413 E_TOO_LARGE（带 message 与 limitBytes）
  · mode=lan 时 origin 必填（http(s) origin，缺省取请求 Origin 头）；它必须与直传时的
    `Origin` 请求头**逐字一致**，客户端 LanTransfer 按它做 CORS 绑定。
  · mode=relay 时只预检连接与大小，不产生任何文件。

POST /api/transfer/upload?clientId=        （网页会话）
  Header: X-File-Name（URI 编码）、Content-Type: application/octet-stream；Body 为原始字节
  → { fileId, name, size, mode: 'relay', maxBytes }
  错误：413 E_TOO_LARGE（message 说明普通 500 MB / 管理员 1 GB）/ 404 / 403 / 500
  · 与旧 POST /api/uploads 同语义、同 FileStore（source='web'），仅限额按账号角色判定。

POST /api/transfer/send                    （网页会话）
  { clientId, fileId }
  → { ok: true, path? }                   等待客户端落盘回执（最长 30 分钟）
  错误：403 / 404 E_NOT_FOUND / 409 E_REMOTE_DISABLED / 503 E_CLIENT_OFFLINE /
        504 E_CLIENT_TIMEOUT / 502 E_INTERNAL

GET /api/transfer/download/:fileId         （网页会话；可带 ?token= 供 <a> 直链）
  → 文件流（Content-Disposition: attachment）；属主或管理员可下载（同 /api/files/:id）
```

- **局域网直传**：`prepare` 返回的 `urls` 是客户端临时监听地址（私网 IPv4，路径 `/receive`）。
  App 先 `GET <url>?token=<token>`（带 `Origin`）确认 `ready: true`，再
  `POST <url>?token=<token>` 以 `application/octet-stream` 发送原始字节；响应
  `{ path, size }`。令牌 5 分钟有效、只允许一次写入，App 需在 prepare 后尽快开始。
  `Origin` 必须与 prepare 的 `origin` **逐字一致**（客户端按它做 CORS 绑定）。
- **强制模式**：接口不自动从 lan 回落 relay；调用方必须按用户选择重试。网页端只做同样的事。
- **限额**：`relayMaxBytes` 为当前会话角色上限（普通 500 MB = 500 × 1024 × 1024，
  管理员 1 GB = 1024 × 1024 × 1024）；局域网不限，`lanMaxBytes` 恒为 null。
- **错误体**：统一 `{ error, message?, limitBytes?, role? }`，HTTP 状态按上表；回调
  超时与 WS 命令同口径（`file.send` 30 分钟）。
- 上传文件仍 24h 自动过期（§2.2）；`GET /api/files` 列表、`DELETE /api/files/:id` 与旧
  接口继续可用，App 可直接复用。

## 可恢复子任务（阶段 08）

子任务的依赖、运行归属与证据由桌面内核管理。桌面核验后的结果摘要进入会话历史，Center 可按原有文本消息回看。核验与派发仍在桌面会话中进行。
