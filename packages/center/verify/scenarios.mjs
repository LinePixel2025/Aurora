/**
 * 场景定义（harness 的探针层）—— 每条场景 = 「用桩机把界面推到某个状态」+「从 DOM 读数判定」。
 *
 * 设计口径（与桌面端 `apps/desktop/src/main/capture.ts` 同一套）：
 * - **每条场景自带前置与收尾**：开头一律 `fresh()`（清空桩机命令记录、恢复默认 status、
 *   reload 页面把上一场景的界面状态清干净）。绝不依赖"上一条场景留下的状态"——
 *   桌面端踩过「前一条探针把跟随关掉后没恢复」的坑，这里从结构上避免。
 * - **只断言真的读到的读数**：`verdict()` 的 pass 是 conditions 表的乘积，readings 里带原始值
 *   （计数、几何、文案），失败时报告里就能复盘；计数类失败还带前几个元素的 outerHTML 摘要。
 * - **等待一律用 waitForSelector / waitForFunction**，不用固定 sleep 硬等（只有"倒计时读数
 *   采样"这类必须观察时间过程的场合才轮询）。
 * - 会话一律用**桩机已知的夹具会话**（面板行点开），而不是点「新建远程会话」——
 *   新建的 sessionId 由服务器生成，桩机不知道它，就没法给那个会话发事件。
 *   只有 `session-create` 场景反过来验证「点了新建真的能进入会话视图」，并顺手把
 *   服务器生成的 sessionId 从面板行里读出来记录进报告。
 */
import { join } from 'node:path'
import {
  FIXTURE_HISTORY_SESSION_ID,
  FIXTURE_HISTORY_TITLE,
  FIXTURE_OPEN_SESSION_ID,
  fixtureHistoryMessages,
} from './stub-client.mjs'

const TIMEOUT = 10_000

/** 桌面 / 移动两套视口（移动场景的判据依赖 390×844） */
export const DESKTOP_VIEWPORT = { width: 1440, height: 900 }
export const MOBILE_VIEWPORT = { width: 390, height: 844 }

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** pass = conditions 的乘积；readings 原样带进报告（口径见文件头） */
function verdict(conditions, readings = {}, notes = []) {
  return {
    pass: Object.values(conditions).every(Boolean),
    conditions,
    ...readings,
    ...(notes.length === 0 ? {} : { notes }),
  }
}

/** 页面侧统一的「可见性」读数：有尺寸才算真的渲染出来（v-if 命中但被裁掉不算） */
const boxReadable = (box) => box !== null && box.h > 0 && box.w > 0

/**
 * 轮询到期望状态，**超时返回最后一次读数**（而不是抛 TimeoutError）。
 *
 * 失败时报告里最需要的是"当时到底读到了什么"：`aria-expanded` 还是 false =
 * 点击没生效，这本身就是判据。用 `waitForFunction` 只会留一句 "Waiting failed"，
 * 复盘时没有信息量（AGENTS 里记着这条教训）。
 */
async function waitForTraceState(read, predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  let last = await read()
  while (!predicate(last) && Date.now() < deadline) {
    await sleep(120)
    last = await read()
  }
  return last
}

// ───────────────────────── 页面侧小工具（Node 侧） ─────────────────────────

/** 清空桩机行为 → 恢复默认 status → reload 到指定 hash（每条场景的前置） */
async function fresh(ctx, options = {}) {
  const { hash = '#/console', expect = '[data-panel="console"]' } = options
  ctx.stub.commands.length = 0
  ctx.stub.resetStatus()
  await ctx.page.evaluate((target) => {
    window.location.hash = target
  }, hash)
  await ctx.page.reload({ waitUntil: 'domcontentloaded' })
  await ctx.page.waitForSelector(expect, { timeout: TIMEOUT })
  if (hash.startsWith('#/console')) await waitClientStatus(ctx.page)
}

/**
 * 等选中设备的状态快照到达。
 *
 * `rail.no-status`（「等待状态…」）只在 `entry.status === null` 时渲染 —— 它的消失就是
 * "status 快照已到"的**界面事实**，比 sleep 稳。语音按钮 / 模型下拉 / 权限芯片全都靠它。
 */
async function waitClientStatus(page) {
  await page.waitForFunction(
    () => document.querySelector('[data-field="rail.no-status"]') === null,
    {
      timeout: TIMEOUT,
    },
  )
}

/** 清登录态并落到指定公开路由（官网 / 登录 / 设备授权场景共用） */
async function freshLoggedOut(ctx, options = { hash: '#/login', expect: '[data-panel="login"]' }) {
  ctx.stub.commands.length = 0
  await ctx.page.evaluate(() => window.localStorage.clear())
  await ctx.page.evaluate((hash) => {
    window.location.hash = hash
  }, options.hash)
  await ctx.page.reload({ waitUntil: 'domcontentloaded' })
  await ctx.page.waitForSelector(options.expect, { timeout: TIMEOUT })
}

/**
 * 等右栏会话面板真的拿到了会话行。
 *
 * 保留一条**恢复动作**（点面板自己的「刷新」）：这是用户遇到首拉失败时会走的真实路径。
 * 说明：那个「面板挂载时的首拉落在 WS 握手期、命令当场失败」的竞态**已修**
 * （`lib/socket.ts` 的 `command()` 现在会有界等待连接就绪再发），`panel-sessions` /
 * `panel-model` 两个场景断言首拉成功、不再需要这里兜底。留着它是因为面板本身还有
 * 「刷新」按钮，顺手当清场用，且能顺带覆盖那条按钮。
 */
async function ensurePanelSessions(page) {
  await page.waitForFunction(
    () => (document.querySelector('[data-field="shell.ws"]')?.textContent ?? '').includes('已连接'),
    { timeout: TIMEOUT },
  )
  const hadError = await page.evaluate(
    () => document.querySelector('[data-field="panel.error"]') !== null,
  )
  if (hadError) await page.click('[data-action="panel.refresh"]')
  await page.waitForSelector('[data-field="panel.session-row"]', { timeout: TIMEOUT })
  return { hadError }
}

/**
 * 清掉服务器**回放**进来的旧提问卡。
 *
 * 服务器把未过期的提问存在 `pendingAsks` 里，新网页连接一建立就回放（hub.sendPendingAsksTo）——
 * 于是"上一条 ask 场景留下的卡"会出现在下一条场景里，而卡上没有任何 requestId 锚点，
 * 探针只能靠"点第一张卡的按钮"猜是哪一张（踩过：`ask-submit` 提交成了上一条的卡）。
 * 这里点卡片自己的「跳过」（真实用户路径），顺带把服务器侧待答表也摘干净。
 */
async function dismissPendingAsks(page) {
  // 回放跟着 WS 连接一起来：先等链路就绪再清，否则清完又被回放一张
  await page.waitForFunction(
    () => (document.querySelector('[data-field="shell.ws"]')?.textContent ?? '').includes('已连接'),
    { timeout: TIMEOUT },
  )
  await sleep(300)
  for (let round = 0; round < 5; round += 1) {
    const remaining = await page.evaluate(() => {
      const button = document.querySelector('[data-action="chat.ask-skip"]')
      if (button === null) return 0
      button.click()
      return document.querySelectorAll('[data-field="chat.ask-user-card"]').length
    })
    if (remaining === 0) return
    await sleep(250)
  }
}

/**
 * 点开一台**桩机已知**的夹具会话（走会话面板的行点击 = 真实用户路径，顺带触发历史回放）。
 * 面板在 390px 视口下是离屏抽屉，因此移动场景不走这里。
 */
async function openFixtureSession(ctx, sessionId = FIXTURE_OPEN_SESSION_ID) {
  const panel = await ensurePanelSessions(ctx.page)
  const clicked = await ctx.page.evaluate((id) => {
    const rows = [...document.querySelectorAll('[data-field="panel.session-row"]')]
    const row = rows.find((item) => item.textContent.includes(id))
    if (row === undefined) return false
    row.querySelector('[data-action="panel.view"]').click()
    return true
  }, sessionId)
  if (!clicked) throw new Error(`会话面板里找不到夹具会话：${sessionId}`)
  await ctx.page.waitForSelector('[data-field="chat.composer-input"]', { timeout: TIMEOUT })
  return panel
}

/** 从面板行里解析服务器刚生成的 sessionId（`session-create` 场景用） */
async function panelSessionIds(page) {
  return page.evaluate(() =>
    [...document.querySelectorAll('[data-field="panel.session-row"]')].map((row) => {
      const match = /center-[0-9a-zA-Z]+/.exec(row.textContent)
      return match === null ? '' : match[0]
    }),
  )
}

/**
 * 等一个子 frame 出现（页面型插件面板的 iframe）。
 *
 * 插件页面是 **sandbox + opaque origin**（`allow-scripts`，无 `allow-same-origin`），
 * Puppeteer 23 仍能拿到它并 evaluate；超时返回 null，让场景把"没加载出来"写进读数。
 */
async function waitForFrame(page, urlPart, timeoutMs = TIMEOUT) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const frame = page.frames().find((item) => item.url().includes(urlPart))
    if (frame !== undefined) return frame
    if (Date.now() > deadline) return null
    await sleep(120)
  }
}

/** 轨迹容器在流式期间是 `chat.trace-live`，收尾后才是 `chat.trace` —— 两种都算"轨迹在" */
async function ensureTraceOpen(page) {
  return page.evaluate(() => {
    const toggle = document.querySelector('[data-action="chat.trace-toggle"]')
    if (toggle === null) return { found: false, wasExpanded: null, clicked: false }
    const wasExpanded = toggle.getAttribute('aria-expanded') === 'true'
    if (!wasExpanded) toggle.click()
    return { found: true, wasExpanded, clicked: !wasExpanded }
  })
}

/**
 * 失败时的 DOM 摘要（由 run.mjs 在 `pass === false` 时调用）：把所有 `data-*` 锚点的命中数
 * 与头几个元素的 outerHTML 摘录进报告 —— 没有它，一条计数断言失败时只能看到"期望 1 得到 0"。
 */
export async function domDigest(page) {
  return page
    .evaluate(() => {
      const attrs = ['data-panel', 'data-field', 'data-action', 'data-switch']
      const digest = {}
      for (const attr of attrs) {
        for (const node of document.querySelectorAll(`[${attr}]`)) {
          const value = node.getAttribute(attr)
          const key = `${attr}=${value}`
          const entry = digest[key] ?? { count: 0, samples: [] }
          entry.count += 1
          if (entry.samples.length < 2) entry.samples.push(node.outerHTML.slice(0, 200))
          digest[key] = entry
        }
      }
      return digest
    })
    .catch(() => ({}))
}

// ───────────────────────── 事件夹具（AgentEvent 形状取自 shared/ipc/types.ts） ─────────────────────────

const REQUEST_ID = 'req-verify-1'
const MESSAGE_ID = 'msg-verify-1'

const textEvent = (delta) => ({
  type: 'text',
  requestId: REQUEST_ID,
  round: 0,
  messageId: MESSAGE_ID,
  delta,
})

const reasoningEvent = (delta) => ({
  type: 'reasoning',
  requestId: REQUEST_ID,
  round: 0,
  messageId: MESSAGE_ID,
  delta,
})

const toolEvent = (call) => ({
  type: 'tool',
  requestId: REQUEST_ID,
  round: 0,
  messageId: MESSAGE_ID,
  call,
})

const doneEvent = () => ({ type: 'done', requestId: REQUEST_ID })

const userMessageEvent = (content) => ({
  type: 'user-message',
  requestId: REQUEST_ID,
  content,
  createdAt: Date.now(),
})

/** `task` 子代理快照夹具：permission=write、2 步、带报告与只读对话（对话里有一次工具调用） */
function subagentSnapshot() {
  const startedAt = Date.now() - 12_000
  return {
    taskId: 'sub-verify-1',
    callId: 'call-task-1',
    description: '整理本周课件',
    prompt: '把本月的课件按科目归类，并报告每科份数',
    status: 'success',
    startedAt,
    endedAt: startedAt + 11_500,
    steps: [
      { id: 'step-1', kind: 'tool', name: 'grep', state: 'success', summary: '扫描 12 个文件' },
      { id: 'step-2', kind: 'text', text: '已按科目分组，准备写回报告。' },
    ],
    toolCalls: 1,
    report: '共 12 份课件：数学 3、语文 2、英语 4、物理 3。',
    permission: 'write',
    tools: ['read_file', 'grep'],
    evidence: {
      touchedFiles: ['D:\\Aurora\\课件\\数学.pptx'],
      keyResults: [{ tool: 'grep', summary: '命中 12 个文件' }],
      failures: ['英语课件有一份无法读取'],
    },
    messages: [
      { id: 'sa-u-1', role: 'user', text: '把本月的课件按科目归类，并报告每科份数' },
      {
        id: 'sa-a-1',
        role: 'assistant',
        text: '先看目录里有哪些文件。',
        toolCalls: [
          {
            id: 'sa-t-1',
            name: 'grep',
            args: '{"pattern":"课件"}',
            state: 'success',
            summary: '命中 12 个文件',
            output: '12 个文件命中',
          },
        ],
      },
      { id: 'sa-a-2', role: 'assistant', text: '共 12 份课件：数学 3、语文 2、英语 4、物理 3。' },
    ],
  }
}

async function waitForJobCard(page, step) {
  await page.waitForFunction(
    (text) => {
      const card = document.querySelector('[data-field="chat.job-card"]')
      if (!card?.textContent.includes(text) || !card.getBoundingClientRect().height) return false
      for (let el = card; el; el = el.parentElement) {
        if (Number(getComputedStyle(el).opacity) < 0.99) return false
      }
      return true
    },
    { timeout: TIMEOUT },
    step,
  )
}

function jobSummary() {
  return {
    id: 'job-verify-1',
    sessionId: FIXTURE_OPEN_SESSION_ID,
    status: 'paused',
    round: 1,
    maxRounds: 3,
    usedTokens: 12_345,
    maxTotalTokens: 100_000,
    autoContinued: 0,
    pendingReason: 'max-rounds',
    stepCount: 4,
    lastStep: '写入归档清单',
    updatedAt: new Date().toISOString(),
  }
}

/**
 * 1×1 PNG（base64）：`composer-paste` 场景用它合成剪贴板文件。
 *
 * 必须是**真的能解码的 PNG**：缩略图是 `<img src="blob:">`，假字节会让浏览器出裂图，
 * 探针读到 `naturalWidth === 0` 就分不清"没显示"与"图片坏了"。
 */
const PASTE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

/** Markdown 夹具：围栏 ts 代码块 + GFM 表格 + 外链（三样都是渲染契约的硬点） */
const MARKDOWN_FIXTURE = [
  '# 渲染夹具',
  '',
  '代码块与表格都要能在远程会话里正确落版：',
  '',
  '```ts',
  'const answer: number = 42',
  'console.log(answer)',
  '```',
  '',
  '| 科目 | 份数 |',
  '| --- | --- |',
  '| 数学 | 3 |',
  '| 语文 | 2 |',
  '',
  '[外部文档](https://example.com/docs)',
].join('\n')

const CONFIRM_REQUEST = (confirmId, ttlMs = 60_000) => ({
  confirmId,
  sessionId: FIXTURE_OPEN_SESSION_ID,
  toolName: 'run_command',
  input: { command: 'Remove-Item -Recurse temp' },
  createdAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + ttlMs).toISOString(),
})

const ASK_OPTIONS = [
  { label: '科目资料文件夹', description: '按课程表科目分类存放' },
  { label: '桌面「本周课件」', description: '先堆在桌面，手动再整理' },
  { label: '先别移动文件' },
]

const askRequest = (requestId, ttlMs = 180_000) => ({
  requestId,
  sessionId: FIXTURE_OPEN_SESSION_ID,
  question: '要把归档后的课件放到哪个目录？',
  header: '目标目录',
  options: ASK_OPTIONS,
  multiSelect: false,
  expiresAt: Date.now() + ttlMs,
})

// ───────────────────────── 场景表 ─────────────────────────

export const SCENARIOS = [
  // ── 1. 官网首页：公开入口、下载与真实控制台预览 ──
  {
    name: 'landing-page',
    loggedOut: true,
    async run(ctx) {
      await freshLoggedOut(ctx, { hash: '#/', expect: '[data-panel="landing"]' })
      await ctx.page.waitForSelector('.download-ticket .download-button', { timeout: TIMEOUT })
      await ctx.page.waitForFunction(
        () =>
          !(document.querySelector('.download-ticket small')?.textContent ?? '').includes(
            '正在读取',
          ),
        undefined,
        { timeout: TIMEOUT },
      )
      const reading = await ctx.page.evaluate(() => {
        const download = document.querySelector('[data-action="landing.download"]')
        const disabledDownload = document.querySelector('.download-button--disabled')
        const downloadState = document.querySelector('.download-ticket small')?.textContent ?? ''
        const preview = document.querySelector('.stage-frame img')
        const header = document.querySelector('.public-header')
        const headerStyle = header instanceof HTMLElement ? getComputedStyle(header) : null
        const headerBackground = headerStyle?.backgroundColor ?? ''
        const alpha = /^rgba\([^)]*,\s*([\d.]+)\)$/.test(headerBackground)
          ? Number(/^rgba\([^)]*,\s*([\d.]+)\)$/.exec(headerBackground)?.[1] ?? '1')
          : Number(/\/\s*([\d.]+)\s*\)$/.exec(headerBackground)?.[1] ?? '1')
        const heroCopy = document.querySelector('.hero-copy')
        const headerZ =
          headerStyle?.zIndex !== undefined ? Number.parseFloat(headerStyle.zIndex) : Number.NaN
        const heroZ =
          heroCopy instanceof HTMLElement
            ? Number.parseFloat(getComputedStyle(heroCopy).zIndex)
            : Number.NaN
        const resources = performance.getEntriesByType('resource')
        const heavyResources = resources
          .filter((entry) =>
            /UsageView|charts-|mermaid|katex|Axis-|HarmonyOS_Sans_SC_/i.test(entry.name),
          )
          .map((entry) => entry.name)
        return {
          landing: document.querySelectorAll('[data-panel="landing"]').length,
          nav: document.querySelectorAll('.public-nav button').length,
          headline: document.querySelector('.hero h1')?.textContent?.trim() ?? '',
          downloadHref: download?.getAttribute('href') ?? '',
          disabledDownload: disabledDownload !== null,
          downloadState,
          releaseNotes: document.querySelectorAll('[data-field="landing.release-notes"]').length,
          previewLoaded: preview instanceof HTMLImageElement && preview.naturalWidth > 0,
          headerBackground,
          headerAlpha: alpha,
          headerBackdrop: headerStyle?.backdropFilter ?? '',
          headerZ,
          heroZ,
          console: document.querySelectorAll('[data-panel="console"]').length,
          login: document.querySelectorAll('[data-panel="login"]').length,
          transferBytes: Math.round(
            resources.reduce((total, entry) => total + (entry.transferSize || 0), 0),
          ),
          heavyResources,
        }
      })
      return verdict(
        {
          landing: reading.landing === 1,
          nav: reading.nav >= 4,
          headline: reading.headline.includes('Windows'),
          download: reading.downloadHref.startsWith('/api/updates/'),
          noGithubDownload: !reading.downloadHref.includes('github.com'),
          releaseNotesShown: reading.releaseNotes === 1,
          previewLoaded: reading.previewLoaded,
          headerGlass: reading.headerAlpha < 1 && /blur/i.test(reading.headerBackdrop),
          headerAboveContent:
            Number.isFinite(reading.headerZ) &&
            Number.isFinite(reading.heroZ) &&
            reading.headerZ > reading.heroZ,
          noConsole: reading.console === 0,
          noLoginForm: reading.login === 0,
          noHeavyChunks: reading.heavyResources.length === 0,
          transferBudget: reading.transferBytes < 1_600_000,
        },
        { reading },
      )
    },
  },

  // ── 2. 登录页（必须处于未登录态） ──
  {
    name: 'login-page',
    loggedOut: true,
    async run(ctx) {
      await freshLoggedOut(ctx)
      const reading = await ctx.page.evaluate(() => ({
        login: document.querySelectorAll('[data-panel="login"]').length,
        username: document.querySelectorAll('[data-field="login.username"]').length,
        password: document.querySelectorAll('[data-field="login.password"]').length,
        submit: document.querySelectorAll('[data-action="login.submit"]').length,
        console: document.querySelectorAll('[data-panel="console"]').length,
      }))
      return verdict(
        {
          loginPanel: reading.login === 1,
          username: reading.username === 1,
          password: reading.password === 1,
          submit: reading.submit === 1,
          noConsole: reading.console === 0,
        },
        { reading },
      )
    },
  },

  // ── 2. 设备授权页（假展示码 → 链接无效） ──
  {
    name: 'device-page',
    async run(ctx) {
      await fresh(ctx)
      await ctx.page.evaluate(() => {
        window.location.hash = '#/device?code=ABCD-1234'
      })
      await ctx.page.waitForFunction(() => document.body.innerText.includes('链接无效'), {
        timeout: TIMEOUT,
      })
      const reading = await ctx.page.evaluate(() => ({
        devicePanel: document.querySelectorAll('[data-panel="device"]').length,
        title: document.querySelector('.device-title')?.textContent?.trim() ?? '',
        hasInvalidText: document.body.innerText.includes('链接无效'),
      }))
      return verdict(
        {
          devicePanel: reading.devicePanel === 1,
          invalidText: reading.hasInvalidText,
        },
        { reading },
      )
    },
  },

  // ── 3. 控制台空态 ──
  {
    name: 'console-empty',
    async run(ctx) {
      await fresh(ctx)
      const reading = await ctx.page.evaluate(() => {
        const button = document.querySelector('[data-action="console.new-session"]')
        const rect = button === null ? null : button.getBoundingClientRect()
        return {
          console: document.querySelectorAll('[data-panel="console"]').length,
          pendingBar: document.querySelectorAll('[data-panel="pending-bar"]').length,
          newSession: document.querySelectorAll('[data-action="console.new-session"]').length,
          newSessionBox:
            rect === null ? null : { w: Math.round(rect.width), h: Math.round(rect.height) },
          composer: document.querySelectorAll('[data-field="chat.composer-input"]').length,
        }
      })
      return verdict(
        {
          console: reading.console === 1,
          noPendingBar: reading.pendingBar === 0,
          newSessionButton: reading.newSession === 1,
          // 「按钮在空态里可见」：有尺寸才算真的渲染出来（v-if 命中但被裁掉不算）
          newSessionVisible: boxReadable(reading.newSessionBox),
          noComposerWhenNoSession: reading.composer === 0,
        },
        { reading },
      )
    },
  },

  // ── 4. 左栏设备行与能力位芯片 ──
  {
    name: 'rail-clients',
    async run(ctx) {
      await fresh(ctx)
      await ctx.page.waitForSelector('[data-field="rail.client-row"]', { timeout: TIMEOUT })
      const reading = await ctx.page.evaluate(() => ({
        clientRow: document.querySelectorAll('[data-field="rail.client-row"]').length,
        onlineDot: document.querySelectorAll('[data-field="rail.online-dot"]').length,
        onlineDotOn: document.querySelectorAll('[data-field="rail.online-dot"].on').length,
        voiceStt: document.querySelectorAll('[data-field="rail.voice-stt"]').length,
        voiceSttText:
          document.querySelector('[data-field="rail.voice-stt"]')?.textContent?.trim() ?? '',
        voiceTts: document.querySelectorAll('[data-field="rail.voice-tts"]').length,
        remoteSession: document.querySelectorAll('[data-field="rail.remote-session"]').length,
      }))
      return verdict(
        {
          clientRow: reading.clientRow >= 1,
          onlineDot: reading.onlineDot >= 1,
          voiceStt: reading.voiceStt >= 1,
          voiceSttLabel: reading.voiceSttText === '语音输入',
          voiceTts: reading.voiceTts >= 1,
        },
        { reading },
      )
    },
  },

  // ── 5. 语音门控：未上报 voice → 连按钮都不渲染 ──
  {
    name: 'voice-gating-off',
    async run(ctx) {
      await fresh(ctx)
      // 先把会话开起来：否则 `chat.mic` 的 0 是"组件根本没渲染"这种恒真的负对照
      await openFixtureSession(ctx)
      await ctx.page.waitForSelector('[data-field="chat.mic"]', { timeout: TIMEOUT })
      // status 是整体覆盖：把 voice 置为 undefined 即"旧客户端不上报该字段"
      ctx.stub.pushStatus({ voice: undefined })
      await ctx.page
        .waitForFunction(() => document.querySelector('[data-field="chat.mic"]') === null, {
          timeout: TIMEOUT,
        })
        .catch(() => undefined)
      const reading = await ctx.page.evaluate(() => ({
        mic: document.querySelectorAll('[data-field="chat.mic"]').length,
        railVoiceStt: document.querySelectorAll('[data-field="rail.voice-stt"]').length,
        railVoiceTts: document.querySelectorAll('[data-field="rail.voice-tts"]').length,
        railRemoteSession: document.querySelectorAll('[data-field="rail.remote-session"]').length,
        composer: document.querySelectorAll('[data-field="chat.composer-input"]').length,
        railRow: document.querySelectorAll('[data-field="rail.client-row"]').length,
      }))
      return verdict(
        {
          // 负对照必须挂在"别的都还在"之上：composer / 设备行 / 其它能力位都在
          composerPresent: reading.composer === 1,
          railRowPresent: reading.railRow >= 1,
          otherCapabilityStillThere: reading.railRemoteSession >= 1,
          micGone: reading.mic === 0,
          railVoiceGone: reading.railVoiceStt === 0 && reading.railVoiceTts === 0,
        },
        { reading },
      )
    },
  },

  // ── 6. 语音门控：上报 voice → 麦克风与朗读按钮都在 ──
  {
    name: 'voice-gating-on',
    async run(ctx) {
      await fresh(ctx)
      await openFixtureSession(ctx)
      await ctx.page.waitForSelector('[data-field="chat.mic"]', { timeout: TIMEOUT })
      ctx.stub.sendEvent(FIXTURE_OPEN_SESSION_ID, textEvent('这条消息用于验证朗读按钮。'))
      await ctx.page.waitForFunction(
        () =>
          (document.querySelector('[data-field="chat.markdown"]')?.textContent ?? '').includes(
            '朗读按钮',
          ),
        { timeout: TIMEOUT },
      )
      ctx.stub.sendEvent(FIXTURE_OPEN_SESSION_ID, doneEvent())
      await ctx.page.waitForSelector('[data-action="speak-message"]', { timeout: TIMEOUT })
      const reading = await ctx.page.evaluate(() => ({
        mic: document.querySelectorAll('[data-field="chat.mic"]').length,
        speak: document.querySelectorAll('[data-action="speak-message"]').length,
        speakText:
          document.querySelector('[data-action="speak-message"]')?.textContent?.trim() ?? '',
      }))
      return verdict({ mic: reading.mic === 1, speakButton: reading.speak === 1 }, { reading })
    },
  },

  // ── 7. 新建远程会话 → 会话视图三件套 ──
  {
    name: 'session-create',
    async run(ctx) {
      await fresh(ctx)
      // 先记下夹具会话（session.list 的回执），新建后的**差集**才是服务器的 create 真的生效 ——
      // 只判"面板里有 center- 开头的行"会被夹具本身喂饱（恒真的负对照）
      await ensurePanelSessions(ctx.page)
      const idsBefore = await panelSessionIds(ctx.page)
      await ctx.page.click('[data-action="console.new-session"]')
      await ctx.page.waitForSelector('[data-field="chat.composer-input"]', { timeout: TIMEOUT })
      const reading = await ctx.page.evaluate(() => ({
        messages: document.querySelectorAll('[data-field="chat.messages"]').length,
        composer: document.querySelectorAll('[data-field="chat.composer-input"]').length,
        permission: document.querySelectorAll('[data-field="chat.permission"]').length,
        model: document.querySelectorAll('[data-field="chat.model"]').length,
        effort: document.querySelectorAll('[data-field="chat.reasoningEffort"]').length,
        modelText: document.querySelector('[data-field="chat.model"]')?.textContent?.trim() ?? '',
        permissionText:
          document.querySelector('[data-field="chat.permission"]')?.textContent?.trim() ?? '',
      }))
      const idsAfter = await panelSessionIds(ctx.page)
      const created = idsAfter.find((id) => !idsBefore.includes(id))
      return verdict(
        {
          stream: reading.messages === 1,
          composer: reading.composer === 1,
          permissionChip: reading.permission === 1,
          modelChip: reading.model === 1,
          effortChip: reading.effort === 1,
          // 服务器生成的 center- 会话 id 真的进了面板（新建链路走通）
          serverSessionId: created !== undefined && created.startsWith('center-'),
        },
        { reading, idsBefore, idsAfter, created },
      )
    },
  },

  // ── 8. 用户消息胶囊 ──
  {
    name: 'user-message',
    async run(ctx) {
      await fresh(ctx)
      await openFixtureSession(ctx)
      ctx.stub.sendEvent(FIXTURE_OPEN_SESSION_ID, userMessageEvent('帮我把课件按科目归档'))
      await ctx.page.waitForSelector('[data-field="chat.user-message"]', { timeout: TIMEOUT })
      const reading = await ctx.page.evaluate(() => {
        const row = document.querySelector('[data-field="chat.user-message"]')
        const bubble = row?.querySelector('.bubble') ?? null
        const radiusRaw = bubble === null ? '' : getComputedStyle(bubble).borderRadius
        const radius = Number.parseFloat(radiusRaw)
        return {
          count: document.querySelectorAll('[data-field="chat.user-message"]').length,
          text: row?.textContent?.trim() ?? '',
          radiusRaw,
          radius,
        }
      })
      return verdict(
        {
          rendered: reading.count >= 1,
          capsule: Number.isFinite(reading.radius) && reading.radius >= 12,
        },
        { reading },
      )
    },
  },

  // ── 9. 流式正文：增量合并 + 流式光标（光标要在 done 之前断言） ──
  {
    name: 'streaming-text',
    async run(ctx) {
      await fresh(ctx)
      await openFixtureSession(ctx)
      ctx.stub.sendEvent(FIXTURE_OPEN_SESSION_ID, textEvent('第一段增量'))
      const caretDuringStreaming = await ctx.page
        .waitForFunction(
          () => {
            const bodies = document.querySelectorAll('.assistant-body')
            const last = bodies[bodies.length - 1]
            return last !== undefined && last.querySelector('.streaming-caret') !== null
          },
          { timeout: TIMEOUT },
        )
        .then(() => true)
        .catch(() => false)
      ctx.stub.sendEvent(FIXTURE_OPEN_SESSION_ID, textEvent('、第二段增量'))
      await ctx.page.waitForFunction(
        () => {
          const markdown = document.querySelector('[data-field="chat.markdown"]')
          return (markdown?.textContent ?? '').includes('第一段增量、第二段增量')
        },
        { timeout: TIMEOUT },
      )
      const textDuring = await ctx.page.evaluate(
        () => document.querySelector('[data-field="chat.markdown"]')?.textContent?.trim() ?? '',
      )
      ctx.stub.sendEvent(FIXTURE_OPEN_SESSION_ID, doneEvent())
      const caretAfter = await ctx.page
        .waitForFunction(() => document.querySelector('.streaming-caret') === null, {
          timeout: TIMEOUT,
        })
        .then(() => true)
        .catch(() => false)
      const reading = await ctx.page.evaluate(() => ({
        markdown: document.querySelectorAll('[data-field="chat.markdown"]').length,
        text: document.querySelector('[data-field="chat.markdown"]')?.textContent?.trim() ?? '',
        carets: document.querySelectorAll('.streaming-caret').length,
      }))
      return verdict(
        {
          markdown: reading.markdown >= 1,
          bothDeltas: reading.text === '第一段增量、第二段增量',
          caretDuringStreaming,
          caretGoneAfterDone: caretAfter && reading.carets === 0,
        },
        { reading, textDuring },
      )
    },
  },

  // ── 10. Markdown 渲染契约：代码块 / 表格 / 外链 / 复制按钮 ──
  {
    name: 'markdown-code',
    async run(ctx) {
      await fresh(ctx)
      await openFixtureSession(ctx)
      ctx.stub.sendEvent(FIXTURE_OPEN_SESSION_ID, textEvent(MARKDOWN_FIXTURE))
      await ctx.page.waitForSelector('.code-block', { timeout: TIMEOUT })
      ctx.stub.sendEvent(FIXTURE_OPEN_SESSION_ID, doneEvent())
      const counts = await ctx.page.evaluate(() => ({
        codeBlock: document.querySelectorAll('.code-block').length,
        codeCopy: document.querySelectorAll('.code-copy').length,
        table: document.querySelectorAll('.md-table').length,
        link: document.querySelectorAll('.md-link[target="_blank"][rel*="noopener"]').length,
        linkRel: document.querySelector('.md-link')?.getAttribute('rel') ?? '',
      }))
      // 点复制：`navigator.clipboard`（localhost 是安全上下文）或 execCommand 回落
      await ctx.page.hover('.code-block').catch(() => undefined)
      await ctx.page.click('.code-copy')
      const labelCopied = await ctx.page
        .waitForFunction(
          () => (document.querySelector('.code-copy-label')?.textContent ?? '').trim() === '已复制',
          { timeout: 2500 },
        )
        .then(() => true)
        .catch(() => false)
      const labelAfterClick = await ctx.page.evaluate(() =>
        (document.querySelector('.code-copy-label')?.textContent ?? '').trim(),
      )
      // 1.4s 后回退成「复制」（MessageStream 的 setTimeout 口径）
      const labelReverted = await ctx.page
        .waitForFunction(
          () => (document.querySelector('.code-copy-label')?.textContent ?? '').trim() === '复制',
          { timeout: 4000 },
        )
        .then(() => true)
        .catch(() => false)
      return verdict(
        {
          codeBlock: counts.codeBlock >= 1,
          codeCopy: counts.codeCopy >= 1,
          table: counts.table >= 1,
          externalLink: counts.link >= 1,
          copyLabel: labelCopied,
          copyReverts: labelReverted,
        },
        { counts, labelAfterClick },
      )
    },
  },

  // ── 11. 轨迹收尾折叠（思考 + 2 步工具 + 正文） ──
  {
    name: 'trace-collapsed',
    async run(ctx) {
      await fresh(ctx)
      await openFixtureSession(ctx)
      ctx.stub.sendEvent(FIXTURE_OPEN_SESSION_ID, reasoningEvent('先读课程表，再按科目分组。'))
      await sleep(60)
      ctx.stub.sendEvent(
        FIXTURE_OPEN_SESSION_ID,
        toolEvent({
          id: 'call-1',
          name: 'read_file',
          state: 'running',
          input: { path: 'D:/课件/a.pdf' },
        }),
      )
      await sleep(60)
      ctx.stub.sendEvent(
        FIXTURE_OPEN_SESSION_ID,
        toolEvent({
          id: 'call-1',
          name: 'read_file',
          state: 'success',
          input: { path: 'D:/课件/a.pdf' },
          outputSummary: '已读取（2.1 MB）',
        }),
      )
      await sleep(60)
      ctx.stub.sendEvent(
        FIXTURE_OPEN_SESSION_ID,
        toolEvent({
          id: 'call-2',
          name: 'write_file',
          state: 'running',
          input: { path: 'D:/归档/a.pdf' },
        }),
      )
      await sleep(60)
      ctx.stub.sendEvent(
        FIXTURE_OPEN_SESSION_ID,
        toolEvent({
          id: 'call-2',
          name: 'write_file',
          state: 'success',
          input: { path: 'D:/归档/a.pdf' },
          outputSummary: '已写入',
        }),
      )
      await sleep(60)
      ctx.stub.sendEvent(FIXTURE_OPEN_SESSION_ID, textEvent('归档完成。'))
      await ctx.page.waitForFunction(
        () =>
          (document.querySelector('[data-field="chat.markdown"]')?.textContent ?? '').includes(
            '归档完成',
          ),
        { timeout: TIMEOUT },
      )
      ctx.stub.sendEvent(FIXTURE_OPEN_SESSION_ID, doneEvent())
      await ctx.page.waitForFunction(
        () => document.querySelectorAll('[data-field="chat.trace"]').length === 1,
        { timeout: TIMEOUT },
      )
      // 给折叠状态机 1.5s（折叠过渡 250ms 级 + 状态更新）——先等到"折了"再判定，
      // 免得把一个慢一拍的折叠判成"没折"
      const foldedInTime = await ctx.page
        .waitForFunction(
          () => {
            const head = document.querySelector('[data-action="chat.trace-toggle"]')
            return head !== null && head.getAttribute('aria-expanded') === 'false'
          },
          { timeout: 1500 },
        )
        .then(() => true)
        .catch(() => false)
      await sleep(400) // 折叠过渡走完再量高度
      const reading = await ctx.page.evaluate(() => {
        const trace = document.querySelector('[data-field="chat.trace"]')
        const head = trace?.querySelector('[data-action="chat.trace-toggle"]') ?? null
        const clip = trace?.querySelector('.trace-clip') ?? null
        const body = trace?.querySelector('.trace-body') ?? null
        return {
          traceCount: document.querySelectorAll('[data-field="chat.trace"]').length,
          liveCount: document.querySelectorAll('[data-field="chat.trace-live"]').length,
          summary:
            trace?.querySelector('[data-field="chat.trace-summary"]')?.textContent?.trim() ?? '',
          ariaExpanded: head?.getAttribute('aria-expanded') ?? null,
          classes: trace?.className ?? '',
          headHeight: head === null ? 0 : Math.round(head.getBoundingClientRect().height),
          clipHeight: clip === null ? 0 : Math.round(clip.getBoundingClientRect().height * 10) / 10,
          bodyHeight: body === null ? 0 : Math.round(body.getBoundingClientRect().height * 10) / 10,
          toolCards: document.querySelectorAll('.tool-card').length,
        }
      })
      return verdict(
        {
          trace: reading.traceCount === 1,
          summaryMentionsThinking: reading.summary.includes('已深度思考'),
          summaryMentionsSteps: reading.summary.includes('2 步'),
          foldedAfterDone:
            foldedInTime && reading.ariaExpanded === 'false' && reading.bodyHeight <= 1,
          headStillTall: reading.headHeight >= 28,
        },
        { reading, foldedInTime },
      )
    },
  },

  // ── 12. 展开后的阅读顺序 + 轨迹左缘竖脊 ──
  {
    name: 'trace-open-order',
    async run(ctx) {
      await fresh(ctx)
      await openFixtureSession(ctx)
      ctx.stub.sendEvent(FIXTURE_OPEN_SESSION_ID, reasoningEvent('先看目录，再决定怎么归类。'))
      await sleep(60)
      ctx.stub.sendEvent(
        FIXTURE_OPEN_SESSION_ID,
        toolEvent({
          id: 'call-1',
          name: 'write_file',
          state: 'success',
          input: { path: 'D:/归档/a.pdf' },
          outputSummary: '已写入',
        }),
      )
      await sleep(60)
      ctx.stub.sendEvent(FIXTURE_OPEN_SESSION_ID, textEvent('归档完成。'))
      await ctx.page.waitForFunction(
        () =>
          document.querySelector('.tool-card') !== null &&
          document.querySelector('.thinking') !== null,
        { timeout: TIMEOUT },
      )
      await sleep(60)
      const toggle = await ensureTraceOpen(ctx.page)
      await ctx.page.waitForFunction(
        () => {
          const head = document.querySelector('[data-action="chat.trace-toggle"]')
          return head !== null && head.getAttribute('aria-expanded') === 'true'
        },
        { timeout: TIMEOUT },
      )
      await sleep(400) // 展开过渡
      const reading = await ctx.page.evaluate(() => {
        const body = document.querySelector('.assistant-body')
        const nodes =
          body === null
            ? []
            : [...body.querySelectorAll('.thinking, .tool-card, [data-field="chat.markdown"]')]
        const order = nodes.map((node) => {
          if (node.classList.contains('thinking')) return 'thinking'
          if (node.classList.contains('tool-card')) return 'tool'
          return 'markdown'
        })
        const traceBody = document.querySelector('.trace-body')
        const spineWidth = traceBody === null ? '' : getComputedStyle(traceBody, '::before').width
        const clip = document.querySelector('.trace-clip')
        return {
          order,
          spineWidth,
          spinePx: Number.parseFloat(spineWidth),
          bodyHeight: clip === null ? 0 : Math.round(clip.getBoundingClientRect().height),
        }
      })
      return verdict(
        {
          orderThinkingFirst: reading.order[0] === 'thinking',
          orderToolSecond: reading.order[1] === 'tool',
          orderMarkdownLast: reading.order[reading.order.length - 1] === 'markdown',
          spineOnePixel: reading.spinePx === 1,
          bodyExpanded: reading.bodyHeight > 0,
        },
        { reading, toggle },
      )
    },
  },

  // ── 13. 思考块：块头文案、正文限高、流式秒数 ──
  {
    name: 'thinking-block',
    async run(ctx) {
      await fresh(ctx)
      await openFixtureSession(ctx)
      ctx.stub.sendEvent(FIXTURE_OPEN_SESSION_ID, reasoningEvent('第一步：读取课程表；'))
      const liveReading = await ctx.page
        .waitForFunction(
          () => document.querySelector('[data-field="chat.thinking-live"]') !== null,
          { timeout: TIMEOUT },
        )
        .then(() => true)
        .catch(() => false)
      const elapsedText = await ctx.page.evaluate(
        () => document.querySelector('.thinking-elapsed')?.textContent?.trim() ?? '',
      )
      const thinkingBody = await ctx.page.evaluate(
        () => document.querySelectorAll('[data-field="chat.thinking-body"]').length,
      )
      ctx.stub.sendEvent(FIXTURE_OPEN_SESSION_ID, reasoningEvent('第二步：按科目分组。'))
      await ctx.page.waitForFunction(
        () => (document.querySelector('.thinking-text')?.textContent ?? '').includes('第二步'),
        { timeout: TIMEOUT },
      )
      ctx.stub.sendEvent(FIXTURE_OPEN_SESSION_ID, textEvent('已整理完。'))
      await sleep(60)
      ctx.stub.sendEvent(FIXTURE_OPEN_SESSION_ID, doneEvent())
      await sleep(300)
      const toggle = await ensureTraceOpen(ctx.page)
      await ctx.page.waitForSelector('[data-field="chat.thinking-body"]', { timeout: TIMEOUT })
      const reading = await ctx.page.evaluate(() => {
        const label = document.querySelector('.thinking-label')
        const text = document.querySelector('[data-field="chat.thinking-text"]')
        return {
          labelText: label?.textContent?.trim() ?? '',
          labelAnchor: document.querySelectorAll('[data-field="chat.thinking-label"]').length,
          maxHeightRaw: text === null ? '' : getComputedStyle(text).maxHeight,
          maxHeightPx: text === null ? 0 : Number.parseFloat(getComputedStyle(text).maxHeight),
          reasoningText: text?.textContent?.trim() ?? '',
          liveCount: document.querySelectorAll('[data-field="chat.thinking-live"]').length,
        }
      })
      return verdict(
        {
          liveWhileStreaming: liveReading,
          elapsedLooksLikeSeconds: /\d+(\.\d+)?s/.test(elapsedText),
          bodyOpenWhileStreaming: thinkingBody >= 1,
          label: reading.labelText === '已深度思考',
          maxHeight220: reading.maxHeightPx === 220,
        },
        {
          reading,
          elapsedText,
          // 探针锚点说明：SPA 的块头是 `.thinking-label`（没有 `chat.thinking-label` 这个 data-field），
          // 这里按"块头文案"的真实锚点读；labelAnchor 记录同名 data-field 的命中数（当前为 0）
          notes: ['思考块头锚点为 .thinking-label（SPA 未提供 data-field="chat.thinking-label"）'],
          toggle,
        },
      )
    },
  },

  // ── 14. 工具行三态：图标唯一、状态点颜色、运行中扫光 ──
  {
    name: 'tool-states',
    async run(ctx) {
      await fresh(ctx)
      await openFixtureSession(ctx)
      ctx.stub.sendEvent(
        FIXTURE_OPEN_SESSION_ID,
        toolEvent({ id: 'call-run', name: 'grep', state: 'running', input: { pattern: '课件' } }),
      )
      await sleep(60)
      ctx.stub.sendEvent(
        FIXTURE_OPEN_SESSION_ID,
        toolEvent({
          id: 'call-ok',
          name: 'read_file',
          state: 'success',
          input: { path: 'D:/课件/a.pdf' },
          outputSummary: '已读取（2.1 MB）',
        }),
      )
      await sleep(60)
      ctx.stub.sendEvent(
        FIXTURE_OPEN_SESSION_ID,
        toolEvent({
          id: 'call-err',
          name: 'run_command',
          state: 'error',
          input: { command: 'dir D:/不存在' },
          outputSummary: '目录不存在',
        }),
      )
      await ctx.page.waitForFunction(() => document.querySelectorAll('.tool-card').length === 3, {
        timeout: TIMEOUT,
      })
      // 三行全部展开（spec：all expanded）
      await ctx.page.evaluate(() => {
        for (const head of document.querySelectorAll(
          '.tool-card [data-action="chat.tool-toggle"]',
        )) {
          head.click()
        }
      })
      await ctx.page.waitForFunction(
        () => document.querySelectorAll('[data-field="chat.tool-body"]').length === 3,
        { timeout: TIMEOUT },
      )
      await sleep(400)
      const reading = await ctx.page.evaluate(() => {
        const token = (name) => {
          const probe = document.createElement('span')
          probe.style.color = `var(${name})`
          document.documentElement.appendChild(probe)
          const value = getComputedStyle(probe).color
          probe.remove()
          return value
        }
        const cards = [...document.querySelectorAll('.tool-card')]
        const rows = cards.map((card) => {
          const dot = card.querySelector('.tool-dot')
          return {
            classes: card.className,
            icons: card.querySelectorAll('.tool-icon').length,
            shimmer: card.querySelector('.tool-head')?.classList.contains('shimmer') ?? false,
            dotColor: dot === null ? '' : getComputedStyle(dot, '::before').backgroundColor,
            nodeDotColor: getComputedStyle(card, '::before').backgroundColor,
            title: card.querySelector('.tool-title')?.textContent?.trim() ?? '',
          }
        })
        return {
          rows,
          toolCard: cards.length,
          toolIcon: document.querySelectorAll('.tool-card .tool-icon').length,
          tokens: {
            running: token('--status-running'),
            ok: token('--status-ok'),
            error: token('--status-error'),
          },
        }
      })
      const byState = (state) => reading.rows.find((row) => row.classes.includes(`t-${state}`))
      const run = byState('running')
      const ok = byState('success')
      const error = byState('error')
      const readingOut = {
        reading: {
          ...reading,
          matched: { run: run ?? null, ok: ok ?? null, error: error ?? null },
        },
      }
      return verdict(
        {
          threeCards: reading.toolCard === 3,
          oneIconEach:
            reading.toolIcon === reading.toolCard && reading.rows.every((row) => row.icons === 1),
          runningColor: run !== undefined && run.dotColor === reading.tokens.running,
          okColor: ok !== undefined && ok.dotColor === reading.tokens.ok,
          errorColor: error !== undefined && error.dotColor === reading.tokens.error,
          runningShimmer: run !== undefined && run.shimmer === true,
          settledNoShimmer:
            ok !== undefined && error !== undefined && !ok.shimmer && !error.shimmer,
        },
        readingOut,
      )
    },
  },

  // ── 15. 工具行展开体：实测高度（--collapse-h）与 scrollHeight 一致 ──
  {
    name: 'tool-collapse',
    async run(ctx) {
      await fresh(ctx)
      await openFixtureSession(ctx)
      ctx.stub.sendEvent(
        FIXTURE_OPEN_SESSION_ID,
        toolEvent({
          id: 'call-1',
          name: 'write_file',
          state: 'running',
          input: { path: 'D:/归档/高等数学-第3讲.pdf' },
        }),
      )
      await sleep(60)
      ctx.stub.sendEvent(
        FIXTURE_OPEN_SESSION_ID,
        toolEvent({
          id: 'call-1',
          name: 'write_file',
          state: 'success',
          input: { path: 'D:/归档/高等数学-第3讲.pdf', mode: 'overwrite' },
          outputSummary: '已写入 2.1 MB（写前快照已留存）',
        }),
      )
      await ctx.page.waitForFunction(() => document.querySelector('.tool-card.settled') !== null, {
        timeout: TIMEOUT,
      })
      await ctx.page.click('.tool-card [data-action="chat.tool-toggle"]')
      await ctx.page.waitForSelector('[data-field="chat.tool-body"]', { timeout: TIMEOUT })
      await ctx.page.waitForFunction(
        () => {
          const body = document.querySelector('[data-field="chat.tool-body"]')
          return body !== null && body.style.getPropertyValue('--collapse-h') !== ''
        },
        { timeout: TIMEOUT },
      )
      await sleep(400) // 过渡（250ms 级）走完再量可见高度
      const reading = await ctx.page.evaluate(() => {
        const body = document.querySelector('[data-field="chat.tool-body"]')
        if (body === null) return { exists: false }
        const raw = body.style.getPropertyValue('--collapse-h').trim()
        const match = /^([0-9]+(\.[0-9]+)?)px$/.exec(raw)
        const measuredPx = match === null ? null : Number(match[1])
        const scrollHeight = body.scrollHeight
        return {
          exists: true,
          raw,
          measuredPx,
          scrollHeight,
          delta: measuredPx === null ? null : Math.abs(measuredPx - scrollHeight),
          visibleHeight: Math.round(body.getBoundingClientRect().height * 10) / 10,
        }
      })
      return verdict(
        {
          bodyExists: reading.exists === true,
          collapseVarParses: reading.measuredPx !== null,
          matchesScrollHeight: reading.delta !== null && reading.delta <= 2,
          notClipped:
            reading.exists === true && Math.abs(reading.visibleHeight - reading.scrollHeight) <= 2,
        },
        { reading },
      )
    },
  },

  // ── 16. 子代理卡：只读镜像（可读写徽章、报告、对话里没有任何输入控件） ──
  {
    name: 'subagent-card',
    async run(ctx) {
      await fresh(ctx)
      await openFixtureSession(ctx)
      const snapshot = subagentSnapshot()
      ctx.stub.sendEvent(
        FIXTURE_OPEN_SESSION_ID,
        toolEvent({
          id: 'call-task-1',
          name: 'task',
          state: 'success',
          input: { description: '整理本周课件' },
          outputSummary: '子代理完成：12 份课件已归类',
          subagent: snapshot,
        }),
      )
      await sleep(80)
      ctx.stub.sendEvent(FIXTURE_OPEN_SESSION_ID, {
        type: 'subagent',
        requestId: REQUEST_ID,
        round: 0,
        messageId: MESSAGE_ID,
        callId: 'call-task-1',
        subagent: snapshot,
      })
      await ctx.page.waitForSelector('[data-action="chat.subagent-toggle"]', { timeout: TIMEOUT })
      const toggle = await ensureTraceOpen(ctx.page)
      await ctx.page.waitForFunction(
        () => {
          const head = document.querySelector('[data-action="chat.trace-toggle"]')
          return head !== null && head.getAttribute('aria-expanded') === 'true'
        },
        { timeout: TIMEOUT },
      )
      await ctx.page.click('[data-action="chat.subagent-toggle"]')
      await ctx.page.waitForSelector('[data-field="chat.subagent-conversation"]', {
        timeout: TIMEOUT,
      })
      const reading = await ctx.page.evaluate(() => {
        const inner = document.querySelector('.subagent[data-field="chat.task-card"]')
        const outer = document.querySelector('.tool-card[data-field="chat.task-card"]')
        const conversation = document.querySelector('[data-field="chat.subagent-conversation"]')
        return {
          taskCardTotal: document.querySelectorAll('[data-field="chat.task-card"]').length,
          taskCardOuter: outer === null ? 0 : 1,
          taskCardInner: inner === null ? 0 : 1,
          taskCardAnchors: [...document.querySelectorAll('[data-field="chat.task-card"]')].map(
            (node) => node.className,
          ),
          permText:
            document.querySelector('[data-field="chat.subagent-perm"]')?.textContent?.trim() ?? '',
          conversation: conversation === null ? 0 : 1,
          inputsInConversation:
            conversation === null
              ? -1
              : conversation.querySelectorAll('textarea, input, [contenteditable]').length,
          report: document.querySelectorAll('[data-field="chat.subagent-report"]').length,
          reportText:
            document.querySelector('[data-field="chat.subagent-report"]')?.textContent?.trim() ??
            '',
          evidencePresent: document.querySelector('[data-field="chat.subagent-evidence"]') !== null,
          subagentToolRows: document.querySelectorAll('[data-action="chat.subagent-tool"]').length,
          progress: document.querySelectorAll('[data-field="chat.subagent-progress"]').length,
        }
      })
      return verdict(
        {
          // ⚠️ 同名锚点在 SPA 里嵌套出现（外层 .tool-card 与内层 .subagent 都带
          // data-field="chat.task-card"），因此判据取"子代理卡恰好一张"这个语义，
          // 原始计数一并记录（见 readings.taskCardAnchors）
          exactlyOneSubagentCard: reading.taskCardInner === 1,
          permWritable: reading.permText === '可读写',
          conversationPresent: reading.conversation === 1,
          conversationReadOnly: reading.inputsInConversation === 0,
          reportPresent: reading.report >= 1 && reading.reportText !== '',
          evidencePresent: reading.evidencePresent === true,
        },
        {
          reading,
          toggle,
          notes: [
            'SPA：data-field="chat.task-card" 在外层 .tool-card 与内层 .subagent 上各出现一次（嵌套重复锚点）',
          ],
        },
      )
    },
  },

  // ── 17. 任务清单卡（job） ──
  {
    name: 'job-card',
    async run(ctx) {
      await fresh(ctx)
      await openFixtureSession(ctx)
      ctx.stub.sendEvent(FIXTURE_OPEN_SESSION_ID, {
        type: 'job',
        requestId: REQUEST_ID,
        job: jobSummary(),
      })
      await ctx.page.waitForSelector('[data-field="chat.job-card"]', { timeout: TIMEOUT })
      const reading = await ctx.page.evaluate(() => {
        const card = document.querySelector('[data-field="chat.job-card"]')
        return {
          count: document.querySelectorAll('[data-field="chat.job-card"]').length,
          status:
            document.querySelector('[data-field="chat.job-status"]')?.textContent?.trim() ?? '',
          text: card?.textContent?.replace(/\s+/g, ' ').trim() ?? '',
        }
      })
      return verdict(
        {
          card: reading.count === 1,
          statusNonEmpty: reading.status !== '',
          roundShape: /第\s*1\s*\/\s*3\s*轮/.test(reading.text),
        },
        { reading },
      )
    },
  },

  // ── 17b. 受限远程续跑（阶段 03 T03.6，docs/12 §6.6）：能力位 + 点击发出 session.resumeJob ──
  {
    name: 'job-resume',
    async run(ctx) {
      await fresh(ctx)
      await openFixtureSession(ctx)
      ctx.stub.sendEvent(FIXTURE_OPEN_SESSION_ID, {
        type: 'job',
        requestId: REQUEST_ID,
        job: jobSummary(),
      })
      await ctx.page.waitForSelector('[data-action="chat.job-resume"]', { timeout: TIMEOUT })
      const since = ctx.stub.mark()
      const before = await ctx.page.evaluate(() => {
        const button = document.querySelector('[data-action="chat.job-resume"]')
        return {
          button: button !== null,
          text: button?.textContent?.replace(/\s+/g, ' ').trim() ?? '',
          hint:
            document.querySelector('[data-field="chat.job-resume-hint"]')?.textContent?.trim() ??
            '',
        }
      })
      await ctx.page.click('[data-action="chat.job-resume"]')
      const cmd = await ctx.stub.waitForCommand('session.resumeJob', {
        since,
        timeout: 4000,
        where: (item) =>
          item.sessionId === FIXTURE_OPEN_SESSION_ID && item.jobId === 'job-verify-1',
      })
      return verdict(
        {
          buttonVisible: before.button,
          buttonText: before.text === '继续',
          noHintWhenResumable: before.hint === '',
          commandSent: cmd !== null,
          commandBound: cmd?.sessionId === FIXTURE_OPEN_SESSION_ID && cmd?.jobId === 'job-verify-1',
          commandCarriesRequestId: typeof cmd?.requestId === 'string' && cmd.requestId !== '',
        },
        { before, cmd },
      )
    },
  },

  ...[
    ['running', '进行中', '修复资料索引'],
    ['done', '已完成', '核验资料索引'],
  ].map(([status, label, step]) => ({
    name: 'job-verification-' + status,
    async run(ctx) {
      await fresh(ctx)
      await openFixtureSession(ctx)
      ctx.stub.sendEvent(FIXTURE_OPEN_SESSION_ID, {
        type: 'job',
        requestId: REQUEST_ID,
        job: { ...jobSummary(), status, pendingReason: undefined, lastStep: step },
      })
      await waitForJobCard(ctx.page, step)
      const states = await ctx.page.evaluate((expected) => {
        const card = document.querySelector('[data-field="chat.job-card"]')
        return {
          visible: card?.getBoundingClientRect().height > 0,
          status:
            card?.querySelector('[data-field="chat.job-status"]')?.textContent.trim() === expected,
          noResume: !card?.querySelector('[data-action="chat.job-resume"]'),
        }
      }, label)
      return verdict(states, states)
    },
  })),
  {
    name: 'job-verification',
    async run(ctx) {
      await fresh(ctx)
      await openFixtureSession(ctx)
      ctx.stub.sendEvent(FIXTURE_OPEN_SESSION_ID, {
        type: 'job',
        requestId: REQUEST_ID,
        job: { ...jobSummary(), pendingReason: 'verification', error: '待核验：资料索引' },
      })
      await waitForJobCard(ctx.page, '待核验：资料索引')
      const states = await ctx.page.evaluate(() => ({
        paused: document.body.textContent.includes('验收未通过'),
        hasReason: document.body.textContent.includes('待核验：资料索引'),
      }))
      return verdict(states, states)
    },
  },

  // ── 17c. 待核对任务 / 旧客户端无能力：不显示续跑按钮，只留「回桌面」提示 ──
  {
    name: 'job-resume-blocked',
    async run(ctx) {
      await fresh(ctx)
      await openFixtureSession(ctx)
      // 1) 待核对（needs-reconcile）：不显示按钮，提示回桌面核对
      ctx.stub.sendEvent(FIXTURE_OPEN_SESSION_ID, {
        type: 'job',
        requestId: REQUEST_ID,
        job: { ...jobSummary(), pendingReason: 'needs-reconcile' },
      })
      await ctx.page.waitForSelector('[data-field="chat.job-resume-hint"]', { timeout: TIMEOUT })
      const reconcile = await ctx.page.evaluate(() => ({
        button: document.querySelectorAll('[data-action="chat.job-resume"]').length,
        hint:
          document.querySelector('[data-field="chat.job-resume-hint"]')?.textContent?.trim() ?? '',
      }))
      // 2) 旧客户端摘掉 resumeJob 能力位（status 整体覆盖）：按钮消失，提示回桌面 / 升级
      ctx.stub.resetStatus()
      ctx.stub.pushStatus({ center: { resumeJob: undefined } })
      ctx.stub.sendEvent(FIXTURE_OPEN_SESSION_ID, {
        type: 'job',
        requestId: REQUEST_ID,
        job: jobSummary(),
      })
      await ctx.page.waitForFunction(
        () => document.querySelector('[data-action="chat.job-resume"]') === null,
        { timeout: TIMEOUT },
      )
      const legacy = await ctx.page.evaluate(() => ({
        button: document.querySelectorAll('[data-action="chat.job-resume"]').length,
        hint:
          document.querySelector('[data-field="chat.job-resume-hint"]')?.textContent?.trim() ?? '',
      }))
      return verdict(
        {
          reconcileNoButton: reconcile.button === 0,
          reconcileHintToDesktop:
            reconcile.hint.includes('核对') && reconcile.hint.includes('桌面'),
          legacyNoButton: legacy.button === 0,
          legacyHintToDesktop: legacy.hint.includes('桌面'),
        },
        { reconcile, legacy },
      )
    },
  },

  // ── 18. 历史回放：折叠轨迹 + 不挂 pending ──
  {
    name: 'history-replay',
    async run(ctx) {
      await fresh(ctx)
      ctx.stub.setHistory(FIXTURE_HISTORY_SESSION_ID, fixtureHistoryMessages())
      await openFixtureSession(ctx, FIXTURE_HISTORY_SESSION_ID)
      await ctx.page.waitForSelector('[data-field="chat.trace"]', { timeout: TIMEOUT })
      await sleep(400)
      const reading = await ctx.page.evaluate(() => {
        const trace = document.querySelector('[data-field="chat.trace"]')
        const head = trace?.querySelector('[data-action="chat.trace-toggle"]') ?? null
        const clip = trace?.querySelector('.trace-clip') ?? null
        return {
          userMessages: document.querySelectorAll('[data-field="chat.user-message"]').length,
          markdown: document.querySelectorAll('[data-field="chat.markdown"]').length,
          traceCount: document.querySelectorAll('[data-field="chat.trace"]').length,
          liveCount: document.querySelectorAll('[data-field="chat.trace-live"]').length,
          ariaExpanded: head?.getAttribute('aria-expanded') ?? null,
          clipHeight: clip === null ? 0 : Math.round(clip.getBoundingClientRect().height),
          pending: document.querySelectorAll('[data-field="chat.pending"]').length,
          title: document.querySelector('.main-title')?.textContent?.trim() ?? '',
        }
      })
      return verdict(
        {
          itemsReplayed: reading.userMessages >= 1 && reading.markdown >= 1,
          collapsedTrace:
            reading.traceCount === 1 && reading.ariaExpanded === 'false' && reading.clipHeight <= 1,
          noPending: reading.pending === 0,
        },
        { reading, historyTitle: FIXTURE_HISTORY_TITLE },
      )
    },
  },

  // ── 19. 确认卡（60s 倒计时） ──
  {
    name: 'pending-confirm',
    async run(ctx) {
      await fresh(ctx)
      ctx.stub.sendConfirm(CONFIRM_REQUEST('conf-verify-1'))
      await ctx.page.waitForSelector('[data-field="chat.confirm-card"]', { timeout: TIMEOUT })
      const reading = await ctx.page.evaluate(() => ({
        bar: document.querySelectorAll('[data-panel="pending-bar"]').length,
        card: document.querySelectorAll('[data-field="chat.confirm-card"]').length,
        countdown: document.querySelector('.countdown')?.textContent?.trim() ?? '',
        approve: document.querySelectorAll('[data-action="chat.confirm-approve"]').length,
        reject: document.querySelectorAll('[data-action="chat.confirm-reject"]').length,
      }))
      return verdict(
        {
          bar: reading.bar === 1,
          card: reading.card === 1,
          countdown: /\d+ 秒后自动拒绝/.test(reading.countdown),
          buttons: reading.approve === 1 && reading.reject === 1,
        },
        { reading },
      )
    },
  },

  // ── 20. 批准确认卡 → 命令回到客户端 ──
  {
    name: 'confirm-approve',
    async run(ctx) {
      await fresh(ctx)
      const since = ctx.stub.mark()
      ctx.stub.sendConfirm(CONFIRM_REQUEST('conf-verify-2'))
      await ctx.page.waitForSelector('[data-action="chat.confirm-approve"]', { timeout: TIMEOUT })
      await ctx.page.click('[data-action="chat.confirm-approve"]')
      const gone = await ctx.page
        .waitForFunction(
          () => document.querySelector('[data-field="chat.confirm-card"]') === null,
          {
            timeout: 2000,
          },
        )
        .then(() => true)
        .catch(() => false)
      const resolved = await ctx.stub.waitForCommand('confirm.resolve', { since, timeout: 3000 })
      const reading = await ctx.page.evaluate(() => ({
        card: document.querySelectorAll('[data-field="chat.confirm-card"]').length,
        bar: document.querySelectorAll('[data-panel="pending-bar"]').length,
      }))
      return verdict(
        {
          cardGoneIn2s: gone && reading.card === 0,
          commandSent: resolved !== null,
          approvedTrue: resolved !== null && resolved.approved === true,
          sameConfirmId: resolved !== null && resolved.confirmId === 'conf-verify-2',
        },
        { reading, resolvedCommand: resolved },
      )
    },
  },

  // ── 21. 提问卡（3 选项 + 自由回答 + 180s 倒计时） ──
  {
    name: 'pending-ask',
    async run(ctx) {
      await fresh(ctx)
      await dismissPendingAsks(ctx.page)
      ctx.stub.sendAsk(askRequest('ask-verify-1'))
      await ctx.page.waitForSelector('[data-field="chat.ask-user-card"]', { timeout: TIMEOUT })
      const reading = await ctx.page.evaluate(() => ({
        card: document.querySelectorAll('[data-field="chat.ask-user-card"]').length,
        question:
          document.querySelector('[data-field="chat.ask-user-question"]')?.textContent?.trim() ??
          '',
        options: document.querySelectorAll('[data-action="chat.ask-option"]').length,
        optionTexts: [...document.querySelectorAll('[data-action="chat.ask-option"]')].map((node) =>
          node.textContent.replace(/\s+/g, ' ').trim(),
        ),
        free: document.querySelectorAll('[data-field="chat.ask-free"]').length,
        countdown: document.querySelector('.countdown')?.textContent?.trim() ?? '',
      }))
      return verdict(
        {
          card: reading.card === 1,
          questionMatches: reading.question === '要把归档后的课件放到哪个目录？',
          threeOptions: reading.options === 3,
          freeInput: reading.free === 1,
          countdown: /\d+ 秒后按未回答继续/.test(reading.countdown),
        },
        { reading },
      )
    },
  },

  // ── 22. 选第 2 个选项并提交 → ask.resolve 带回答 ──
  {
    name: 'ask-submit',
    async run(ctx) {
      await fresh(ctx)
      await dismissPendingAsks(ctx.page)
      const since = ctx.stub.mark()
      ctx.stub.sendAsk(askRequest('ask-verify-2'))
      await ctx.page.waitForSelector('[data-field="chat.ask-user-card"]', { timeout: TIMEOUT })
      await ctx.page.evaluate(() => {
        const options = document.querySelectorAll('[data-action="chat.ask-option"]')
        options[1].click()
      })
      await ctx.page.click('[data-action="chat.ask-submit"]')
      const gone = await ctx.page
        .waitForFunction(
          () => document.querySelector('[data-field="chat.ask-user-card"]') === null,
          {
            timeout: 2500,
          },
        )
        .then(() => true)
        .catch(() => false)
      const resolved = await ctx.stub.waitForCommand('ask.resolve', { since, timeout: 3000 })
      const picked = ASK_OPTIONS[1].label
      return verdict(
        {
          cardGone: gone,
          commandSent: resolved !== null,
          sameRequestId: resolved !== null && resolved.requestId === 'ask-verify-2',
          answersIncludePicked: resolved !== null && (resolved.answers ?? []).includes(picked),
        },
        { resolvedCommand: resolved, picked },
      )
    },
  },

  // ── 23. 提问超时：卡片消失、待办栏收起（倒计时读数采样） ──
  {
    name: 'ask-expired',
    async run(ctx) {
      await fresh(ctx)
      await dismissPendingAsks(ctx.page)
      ctx.stub.sendAsk(askRequest('ask-verify-3', 2000))
      await ctx.page.waitForSelector('[data-field="chat.ask-user-card"]', { timeout: TIMEOUT })
      // 采样倒计时文案：卡在 remainingMs<=0 的那一刻就被父级摘掉，
      // 所以这里记录"最后一次看到的文案"，而不是断言某一帧
      const samples = []
      const deadline = Date.now() + 3600
      while (Date.now() < deadline) {
        const sample = await ctx.page.evaluate(() => ({
          card: document.querySelectorAll('[data-field="chat.ask-user-card"]').length,
          countdown: document.querySelector('.countdown')?.textContent?.trim() ?? '',
        }))
        if (sample.card > 0 && sample.countdown !== '') samples.push(sample.countdown)
        await sleep(250)
      }
      const gone = await ctx.page
        .waitForFunction(
          () =>
            document.querySelector('[data-field="chat.ask-user-card"]') === null &&
            document.querySelector('[data-panel="pending-bar"]') === null,
          { timeout: 3000 },
        )
        .then(() => true)
        .catch(() => false)
      const reading = await ctx.page.evaluate(() => ({
        card: document.querySelectorAll('[data-field="chat.ask-user-card"]').length,
        bar: document.querySelectorAll('[data-panel="pending-bar"]').length,
      }))
      const sawExpiredText = samples.some((text) => text.includes('已过期'))
      const reachedZero = samples.some((text) => /[01] 秒/.test(text))
      return verdict(
        {
          cardGone: gone && reading.card === 0,
          barHidden: reading.bar === 0,
          // 「已过期-ish」：文案出现过"已过期"，或倒计时走到 ≤1 秒（父级在归零那一刻就摘卡，
          // 见 notes —— 「已过期」分支在待办栏里不可达）
          expiredIndicator: sawExpiredText || reachedZero,
        },
        {
          reading,
          countdownSamples: samples,
          sawExpiredText,
          notes: [
            'SPA：待办栏按 remainingMs>0 过滤，归零那一拍整卡摘除；AskCard 的「已过期」分支在栏里不可达（这里记录最后几次倒计时文案）',
          ],
        },
      )
    },
  },

  // ── 24. 文件条 + 文件页 ──
  {
    name: 'files-strip-and-page',
    async run(ctx) {
      await fresh(ctx)
      await openFixtureSession(ctx)
      await ctx.stub.uploadFile({
        name: '高等数学-第3讲.pdf',
        content: 'verify fixture content',
        note: '夹具文件',
      })
      await ctx.page.waitForSelector('[data-field="chat.file-chip"]', { timeout: TIMEOUT })
      const strip = await ctx.page.evaluate(() => ({
        chip: document.querySelectorAll('[data-field="chat.file-chip"]').length,
        text: document.querySelector('[data-field="chat.file-chip"]')?.textContent?.trim() ?? '',
      }))
      await ctx.page.evaluate(() => {
        window.location.hash = '#/files'
      })
      await ctx.page.waitForSelector('[data-panel="files-table"]', { timeout: TIMEOUT })
      const pageReading = await ctx.page.evaluate(() => ({
        panel: document.querySelectorAll('[data-panel="files-table"]').length,
        rows: document.querySelectorAll('[data-field="files.row"]').length,
        del: document.querySelectorAll('[data-action="files.delete"]').length,
        firstName:
          document
            .querySelector('[data-field="files.row"]')
            ?.textContent?.replace(/\s+/g, ' ')
            .trim() ?? '',
      }))
      return verdict(
        {
          stripChip: strip.chip >= 1,
          filesTable: pageReading.panel === 1,
          filesRow: pageReading.rows >= 1,
          deleteButton: pageReading.del >= 1,
        },
        { strip, filesPage: pageReading },
      )
    },
  },

  // ── 25. 自动化页：列表 / 触发 / 编辑器 ──
  {
    name: 'automations',
    async run(ctx) {
      await fresh(ctx, { hash: '#/automations', expect: '[data-panel="automations-page"]' })
      // 首拉要么出卡、要么出错误行（SPA 的「WS 未就绪就发命令」竞态会落进后者）
      await ctx.page.waitForFunction(
        () =>
          document.querySelector('[data-field="automations.card"]') !== null ||
          document.querySelector('.ui-error') !== null,
        { timeout: TIMEOUT },
      )
      const firstLoadError = await ctx.page.evaluate(
        () => document.querySelector('.ui-error')?.textContent?.trim() ?? '',
      )
      // 首拉失败时点页面自己的「刷新」继续（用户路径）；失败本身记进 conditions，不被藏掉
      if (firstLoadError !== '') {
        await ctx.page.click('.ui-btn--ghost')
        await ctx.page.waitForSelector('[data-field="automations.card"]', { timeout: TIMEOUT })
      }
      const list = await ctx.page.evaluate(() => ({
        page: document.querySelectorAll('[data-panel="automations-page"]').length,
        cards: document.querySelectorAll('[data-field="automations.card"]').length,
        builtin: document.querySelectorAll('[data-field="automations.builtin-card"]').length,
      }))
      const since = ctx.stub.mark()
      await ctx.page.click('[data-action="automations.run"]')
      const runCommand = await ctx.stub.waitForCommand('automation.run', { since, timeout: 4000 })
      const stillAlive = await ctx.page.evaluate(
        () => document.querySelectorAll('[data-panel="automations-page"]').length === 1,
      )
      // 触发一次会走 loading 态（列表被替换成 spinner），等编辑按钮回来再点
      await ctx.page.waitForSelector('[data-action="automations.edit"]', { timeout: TIMEOUT })
      await ctx.page.click('[data-action="automations.edit"]')
      await ctx.page.waitForSelector('[data-panel="automation-editor"]', { timeout: TIMEOUT })
      const editor = await ctx.page.evaluate(() => ({
        panel: document.querySelectorAll('[data-panel="automation-editor"]').length,
        fields: document.querySelectorAll('[data-field^="automation."]').length,
        fieldNames: [...document.querySelectorAll('[data-field^="automation."]')].map((node) =>
          node.getAttribute('data-field'),
        ),
      }))
      return verdict(
        {
          page: list.page === 1,
          cards: list.cards >= 1,
          runCommandSent: runCommand !== null,
          runCommandId: runCommand !== null && runCommand.id !== '',
          pageSurvivesRun: stillAlive,
          editor: editor.panel === 1,
          editorFields: editor.fields >= 2,
          firstLoadOk: firstLoadError === '',
        },
        { list, editor, runCommand, firstLoadError },
      )
    },
  },

  // ── 25b. 自动化历史：结果摘要列 + Normal 逐步明细 ──
  {
    name: 'automations-history',
    async run(ctx) {
      ctx.stub.setHistory('auto-verify-1', fixtureHistoryMessages())
      await fresh(ctx, { hash: '#/automations', expect: '[data-panel="automation-history"]' })
      const rows = await ctx.page.evaluate(() => {
        const table = document.querySelector('[data-panel="automation-history"]')
        const text = table?.textContent ?? ''
        return {
          runs: table?.querySelectorAll('tbody tr').length ?? 0,
          summaryShown: text.includes('课件已按科目归档'),
          errorShown: text.includes('通知被系统拦截'),
          noRawSessionId: !text.includes('auto-verify-1'),
          detailButtons:
            table?.querySelectorAll('[data-action="automation.history-detail"]').length ?? 0,
        }
      })
      // Normal 行「看明细」→ 逐个操作组件的结果（失败原因在场）
      await ctx.page.evaluate(() => {
        const buttons = document.querySelectorAll('[data-action="automation.history-detail"]')
        buttons[buttons.length - 1]?.click()
      })
      await ctx.page.waitForSelector('[data-panel="automation-run-detail"] .auto-step', {
        timeout: TIMEOUT,
      })
      const steps = await ctx.page.evaluate(() => {
        const panel = document.querySelector('[data-panel="automation-run-detail"]')
        return {
          items: panel?.querySelectorAll('.auto-step').length ?? 0,
          text: panel?.textContent ?? '',
        }
      })
      return verdict(
        {
          runs: rows.runs === 2,
          summaryShown: rows.summaryShown,
          errorShown: rows.errorShown,
          noRawSessionId: rows.noRawSessionId,
          detailButtons: rows.detailButtons === 2,
          steps: steps.items === 2,
          stepErrorShown: steps.text.includes('通知被系统拦截'),
        },
        { rows, steps },
      )
    },
  },

  // ── 25c. 自动化历史的 Agent 对话回放（复用会话消息流：轨迹折叠 + 工具卡） ──
  {
    name: 'automations-replay',
    async run(ctx) {
      ctx.stub.setHistory('auto-verify-1', fixtureHistoryMessages())
      await fresh(ctx, { hash: '#/automations', expect: '[data-panel="automation-history"]' })
      await ctx.page.click('[data-action="automation.history-detail"]')
      await ctx.page.waitForSelector('[data-panel="automation-run-detail"]', { timeout: TIMEOUT })
      await ctx.page.waitForSelector('[data-field="automation.replay"] [data-field="chat.trace"]', {
        timeout: TIMEOUT,
      })
      await sleep(400)
      const replay = await ctx.page.evaluate(() => {
        const panel = document.querySelector('[data-panel="automation-run-detail"]')
        const scope = panel?.querySelector('[data-field="automation.replay"]') ?? null
        const head = scope?.querySelector('[data-action="chat.trace-toggle"]') ?? null
        const clip = scope?.querySelector('.trace-clip') ?? null
        return {
          userMessages: scope?.querySelectorAll('[data-field="chat.user-message"]').length ?? 0,
          markdown: scope?.querySelectorAll('[data-field="chat.markdown"]').length ?? 0,
          toolCards: scope?.querySelectorAll('.tool-card').length ?? 0,
          ariaExpanded: head?.getAttribute('aria-expanded') ?? null,
          clipHeight: clip === null ? -1 : Math.round(clip.getBoundingClientRect().height),
          meta: panel?.querySelector('.auto-detail-meta')?.textContent?.trim() ?? '',
        }
      })
      return verdict(
        {
          replayRendered: replay.userMessages >= 1 && replay.markdown >= 1,
          toolCards: replay.toolCards >= 1,
          collapsedTrace: replay.ariaExpanded === 'false' && replay.clipHeight <= 1,
          metaHasStatus: replay.meta.includes('成功'),
        },
        { replay },
      )
    },
  },

  // ── 26b. 插件市场（公开浏览）与插件管理（管理员） ──
  {
    name: 'marketplace',
    async run(ctx) {
      await fresh(ctx, { hash: '#/marketplace', expect: '[data-route="marketplace"]' })
      await ctx.page.waitForSelector('[data-plugin-id="com.example.hello"]', { timeout: TIMEOUT })
      const reading = await ctx.page.evaluate(() => {
        const card = document.querySelector('[data-plugin-id="com.example.hello"]')
        const link = card?.querySelector('a.download')
        return {
          cards: document.querySelectorAll('[data-plugin-id]').length,
          name: card?.querySelector('h2')?.textContent?.trim() ?? '',
          version: card?.querySelector('.card-version')?.textContent?.trim() ?? '',
          downloadHref: link?.getAttribute('href') ?? '',
          summary: card?.querySelector('.card-summary')?.textContent?.trim() ?? '',
        }
      })
      return verdict(
        {
          cards: reading.cards >= 1,
          name: reading.name === 'Hello Aurora',
          version: reading.version === 'v1.0.0',
          download: reading.downloadHref.includes('/api/plugins/com.example.hello/download'),
          summary: reading.summary.length > 0,
        },
        { reading },
      )
    },
  },
  {
    name: 'plugins-admin',
    async run(ctx) {
      await fresh(ctx, { hash: '#/pluginsAdmin', expect: '[data-route="pluginsAdmin"]' })
      await ctx.page.waitForSelector('[data-plugin-id="com.example.hello"]', { timeout: TIMEOUT })
      const reading = await ctx.page.evaluate(() => {
        const row = document.querySelector('[data-plugin-id="com.example.hello"]')
        return {
          rows: document.querySelectorAll('[data-plugin-id]').length,
          uploadInput: document.querySelectorAll('input[type="file"]').length,
          versionText: row?.querySelector('.version-list')?.textContent?.trim() ?? '',
          title:
            document.querySelector('[data-route="pluginsAdmin"] h1')?.textContent?.trim() ?? '',
        }
      })
      return verdict(
        {
          rows: reading.rows >= 1,
          upload: reading.uploadInput === 1,
          version: reading.versionText.includes('v1.0.0'),
          title: reading.title === '插件管理',
        },
        { reading },
      )
    },
  },

  // ── 26c. 插件侧栏面板：自动入口 + 声明式渲染 + 远程操作（docs/12 §6.5） ──
  {
    name: 'plugin-panel',
    async run(ctx) {
      await fresh(ctx, { hash: '#/console' })
      await ctx.page.waitForSelector('[data-action="nav.plugin.com.example.hello-board"]', {
        timeout: TIMEOUT,
      })
      const nav = await ctx.page.evaluate(() => {
        const buttons = [...document.querySelectorAll('[data-action^="nav.plugin."]')]
        return {
          entries: buttons.length,
          labels: buttons.map((button) => button.textContent.trim()),
          section: document.querySelector('.sidebar-section-label')?.textContent?.trim() ?? '',
        }
      })

      await ctx.page.click('[data-action="nav.plugin.com.example.hello-board"]')
      await ctx.page.waitForSelector('[data-panel="plugin-schema"] .node-button', {
        timeout: TIMEOUT,
      })
      const initial = await ctx.page.evaluate(() => {
        const scope = document.querySelector('[data-panel="plugin-schema"]')
        return {
          hash: window.location.hash,
          count: scope?.querySelector('.node-kv .kv-value')?.textContent?.trim() ?? '',
          title:
            document.querySelector('[data-panel="plugin-panel"] h1')?.textContent?.trim() ?? '',
          active:
            document
              .querySelector('[data-action="nav.plugin.com.example.hello-board"]')
              ?.classList.contains('active') ?? false,
        }
      })

      // 远程操作：点面板按钮 → `plugin.panelData(method=bump)` → 桩机计数 +1 并回新 schema
      const since = ctx.stub.mark()
      await ctx.page.click('[data-panel="plugin-schema"] .node-button')
      await ctx.page
        .waitForFunction(
          () =>
            document
              .querySelector('[data-panel="plugin-schema"] .node-kv .kv-value')
              ?.textContent?.trim() === '4',
          { timeout: TIMEOUT },
        )
        .catch(() => undefined)
      const after = await ctx.page.evaluate(() => {
        const scope = document.querySelector('[data-panel="plugin-schema"]')
        return {
          count: scope?.querySelector('.node-kv .kv-value')?.textContent?.trim() ?? '',
          toast: document.querySelector('[data-field="plugin.toast"]')?.textContent?.trim() ?? '',
        }
      })
      const call = await ctx.stub.waitForCommand('plugin.panelData', {
        since,
        timeout: 3000,
        where: (cmd) => cmd.method === 'bump',
      })

      return verdict(
        {
          navEntries: nav.entries === 2,
          navLabels: nav.labels.some((label) => label.includes('忙碌计数')),
          navPageLabel: nav.labels.some((label) => label.includes('插件页面')),
          section: nav.section === '插件',
          routed:
            initial.hash.includes('plugin=com.example.hello') &&
            initial.hash.includes('panel=board'),
          title: initial.title === '忙碌计数',
          active: initial.active === true,
          schemaRendered: initial.count === '3',
          updated: after.count === '4',
          toast: after.toast.includes('计数更新为 4'),
          command: call !== null && call.panelId === 'board',
        },
        { nav, initial, after, call },
      )
    },
  },

  // ── 26d. 页面型插件面板：市场 zip + sandbox iframe + postMessage 桥 ──
  {
    name: 'plugin-page',
    async run(ctx) {
      await fresh(ctx, { hash: '#/console' })
      await ctx.page.waitForSelector('[data-action="nav.plugin.com.example.hello-info"]', {
        timeout: TIMEOUT,
      })
      await ctx.page.click('[data-action="nav.plugin.com.example.hello-info"]')
      await ctx.page.waitForSelector('[data-panel="plugin-page-frame"] iframe', {
        timeout: TIMEOUT,
      })
      const frame = await waitForFrame(ctx.page, '/p/com.example.hello/1.0.0/ui/page.html')
      let countText = ''
      let requestError = ''
      if (frame !== null) {
        await frame.waitForSelector('#count', { timeout: TIMEOUT }).catch(() => undefined)
        await frame
          .waitForFunction(
            () => (document.getElementById('count')?.textContent ?? '').startsWith('计数：'),
            { timeout: TIMEOUT },
          )
          .catch(() => undefined)
        countText = await frame
          .evaluate(() => document.getElementById('count')?.textContent?.trim() ?? '')
          .catch(() => '')
        requestError = await frame
          .evaluate(() => {
            const text = document.getElementById('count')?.textContent ?? ''
            return text.startsWith('请求失败') ? text : ''
          })
          .catch(() => '')
      }

      // 页面里的按钮再走一次桥（不是页面加载时那次自动请求）
      const since = ctx.stub.mark()
      if (frame !== null) {
        await frame.click('#refresh').catch(() => undefined)
      }
      const call = await ctx.stub.waitForCommand('plugin.panelData', {
        since,
        timeout: 4000,
        where: (cmd) => cmd.panelId === 'info' && cmd.method === 'status',
      })

      const shell = await ctx.page.evaluate(() => {
        const iframe = document.querySelector('[data-panel="plugin-page-frame"] iframe')
        return {
          sandbox: iframe?.getAttribute('sandbox') ?? '',
          src: iframe?.getAttribute('src') ?? '',
          unavailable:
            document.querySelector('[data-field="plugin.page-unavailable"]')?.textContent?.trim() ??
            '',
          title:
            document.querySelector('[data-panel="plugin-panel"] h1')?.textContent?.trim() ?? '',
          presence:
            document.querySelector('[data-field="plugin.presence"]')?.textContent?.trim() ?? '',
        }
      })

      // 页面自行导航离开：桥在 pagehide 时发 bye → 父页断流并提示；再点刷新应能恢复
      if (frame !== null) {
        await frame
          .evaluate(() => {
            window.location.replace('about:blank')
          })
          .catch(() => undefined)
      }
      const leftNotice = await ctx.page
        .waitForSelector('[data-field="plugin.page-left"]', { timeout: TIMEOUT })
        .then(() => true)
        .catch(() => false)
      await ctx.page.click('[data-action="plugin.refresh"]').catch(() => undefined)
      const restoredFrame = await waitForFrame(ctx.page, '/p/com.example.hello/1.0.0/ui/page.html')
      let restored = false
      if (restoredFrame !== null) {
        await restoredFrame.waitForSelector('#count', { timeout: TIMEOUT }).catch(() => undefined)
        await restoredFrame
          .waitForFunction(
            () => (document.getElementById('count')?.textContent ?? '').startsWith('计数：'),
            { timeout: TIMEOUT },
          )
          .catch(() => undefined)
        restored = await ctx.page.evaluate(
          () => document.querySelector('[data-field="plugin.page-left"]') === null,
        )
      }

      return verdict(
        {
          iframe: frame !== null,
          sandbox: shell.sandbox === 'allow-scripts',
          servedFromZip:
            shell.src.includes('/p/com.example.hello/1.0.0/ui/page.html') &&
            shell.src.includes('panel=info'),
          published: shell.unavailable === '',
          title: shell.title === '插件页面',
          online: shell.presence === '在线',
          bridged: countText === '计数：3（你好）',
          noError: requestError === '',
          clickBridged: call !== null,
          leftDisconnected: leftNotice,
          reopened: restored,
        },
        { countText, requestError, shell, call, leftNotice, restored },
      )
    },
  },

  // ── 26. 管理端：用户表 + 客户端表（在线） ──
  {
    name: 'admin',
    async run(ctx) {
      await fresh(ctx, { hash: '#/admin', expect: '[data-panel="admin-page"]' })
      await ctx.page.waitForSelector('[data-panel="admin-users"]', { timeout: TIMEOUT })
      await ctx.page.waitForSelector('[data-field="admin.client-online"]', { timeout: TIMEOUT })
      const reading = await ctx.page.evaluate(() => ({
        usersPanel: document.querySelectorAll('[data-panel="admin-users"]').length,
        userRows: document.querySelectorAll('[data-field="admin.user-row"]').length,
        clientsPanel: document.querySelectorAll('[data-panel="admin-clients"]').length,
        onlineChips: document.querySelectorAll('[data-field="admin.client-online"]').length,
        onlineText:
          document.querySelector('[data-field="admin.client-online"]')?.textContent?.trim() ?? '',
        clientRows: document.querySelectorAll('[data-field="admin.client-row"]').length,
        officialModels: document.querySelectorAll('[data-panel="official-models"]').length,
        releaseAdmin: document.querySelectorAll('[data-panel="release-admin"]').length,
        releaseNotes: document.querySelector('[data-field="release-notes"]')?.value ?? '',
      }))
      return verdict(
        {
          usersPanel: reading.usersPanel === 1,
          userRows: reading.userRows >= 1,
          clientsPanel: reading.clientsPanel === 1,
          onlineChip: reading.onlineChips >= 1 && reading.onlineText === '在线',
          officialModels: reading.officialModels === 1,
          releaseAdmin: reading.releaseAdmin === 1,
          releaseNotesPrefilled: reading.releaseNotes.includes('Aurora Center'),
        },
        { reading },
      )
    },
  },

  // ── 26c. 管理端官方模型：填写、拉取合并、行内校验与保存拦截 ──
  {
    name: 'official-models',
    async run(ctx) {
      await fresh(ctx, { hash: '#/admin', expect: '[data-panel="admin-page"]' })
      await ctx.page.waitForSelector('[data-field="official.models-table"]', { timeout: TIMEOUT })

      const read = () =>
        ctx.page.evaluate(() => ({
          tabs: document.querySelectorAll('.official-tab').length,
          activeTabState:
            document
              .querySelector('.official-tab--active .official-tab-state')
              ?.textContent?.trim() ?? '',
          rows: document.querySelectorAll('[data-field="official.model-row"]').length,
          openRows: [...document.querySelectorAll('[data-field="official.model-enabled"]')].filter(
            (box) => box.checked,
          ).length,
          headers: [
            ...document.querySelectorAll('[data-field="official.models-table"] thead th'),
          ].map((th) => th.textContent.trim()),
          labels: [...document.querySelectorAll('[data-field="official.models-table"] td')]
            .map((td) => td.getAttribute('data-label'))
            .filter((label) => label !== null),
          count:
            document.querySelector('[data-field="official.models-count"]')?.textContent?.trim() ??
            '',
          keyState:
            document.querySelector('[data-field="official.apikey-state"]')?.textContent?.trim() ??
            '',
          keyError:
            document.querySelector('[data-field="official.key-error"]')?.textContent?.trim() ?? '',
          baseUrl: document.querySelector('[data-field="official.baseurl"]')?.value ?? '',
          defaultModel:
            document.querySelector('[data-field="official.default-model"]')?.value ?? '',
          protocols: document.querySelectorAll('[data-field="official.type"] option').length,
          // 种子模型的 reasoningEffort 是「未指定」（服务端不下发该字段）：
          // 下拉必须显式显示「未指定（按 auto）」，不能是空白
          reasoningText:
            document
              .querySelector('[data-field="official.model-row"] select[aria-label="思考等级"]')
              ?.selectedOptions?.[0]?.textContent?.trim() ?? '',
          dirty: document.querySelector('[data-field="official.dirty"]')?.textContent?.trim() ?? '',
          rowError: document.querySelector('.official-row-error')?.textContent?.trim() ?? '',
          error: document.querySelector('[data-field="official.error"]')?.textContent?.trim() ?? '',
          message:
            document.querySelector('[data-field="official.message"]')?.textContent?.trim() ?? '',
          empty: document.querySelector('.official-models-empty')?.textContent?.trim() ?? '',
        }))

      const initial = await read()

      // ① 拉取模型：合并而不是替换（夹具里已配 2 个，上游有 3 个 → 只新增 1 个且默认未开放）
      await ctx.page.click('[data-action="official.fetch-models"]')
      await ctx.page.waitForFunction(
        () =>
          (document.querySelector('[data-field="official.message"]')?.textContent ?? '').includes(
            '新增',
          ),
        { timeout: TIMEOUT },
      )
      const fetched = await read()

      // ② 全部开放 / 全部关闭
      await ctx.page.click('[data-action="official.enable-all"]')
      const allOpen = await waitForTraceState(read, (state) => state.openRows === 3)
      await ctx.page.click('[data-action="official.disable-all"]')
      const allClosed = await waitForTraceState(read, (state) => state.openRows === 0)
      await ctx.page.click('[data-action="official.enable-all"]')

      // ③ 新增一行 → 空 ID 行内报错；填成已存在的 id → 变成重复报错
      await ctx.page.click('[data-action="official.add-model"]')
      const added = await waitForTraceState(read, (state) => state.rows === 4)
      const idInputs = await ctx.page.$$('[data-field="official.model-id"]')
      const lastInput = idInputs[idInputs.length - 1]
      if (lastInput === undefined) throw new Error('新增的模型行没有 ID 输入框')
      await lastInput.type('verify-model-1')
      const duplicated = await waitForTraceState(read, (state) => state.rowError.includes('重复'))

      // ④ 保存被前端校验拦下（不发请求，服务端配置不变）
      await ctx.page.click('[data-action="official.save"]')
      const blocked = await waitForTraceState(read, (state) => state.error !== '')

      // ⑤ 删掉重复行 → 行内错误消失；切到「图像生成」看该能力自己的空态
      const removeButtons = await ctx.page.$$('[data-action="official.model-remove"]')
      const lastRemove = removeButtons[removeButtons.length - 1]
      if (lastRemove === undefined) throw new Error('新增的模型行没有删除按钮')
      await lastRemove.evaluate((node) => node.scrollIntoView({ block: 'center' }))
      await lastRemove.click()
      await ctx.page.click('[data-action="official.tab-imagegen"]')
      const imagegen = await waitForTraceState(read, (state) => state.empty !== '')

      // ⑥ 图像生成：勾上启用但不填 Base URL → 保存被拦（服务端同款规则的前置版）
      await ctx.page.click('[data-field="official.enabled"]')
      await ctx.page.click('[data-action="official.save"]')
      const imagegenBlocked = await waitForTraceState(read, (state) => state.error !== '')

      // 收尾回到「语言模型」页签：场景结束时的画面要停在信息量最大的那一屏（模型表），
      // 另外单独留一张模型表截图供肉眼核对布局
      await ctx.page.click('[data-action="official.tab-llm"]')
      await ctx.page.waitForSelector('[data-field="official.models-table"]', { timeout: TIMEOUT })
      const tableShot = join(ctx.outDir, `official-models-table-${ctx.theme}.png`)
      await ctx.page.screenshot({ path: tableShot, fullPage: false }).catch(() => undefined)
      const restored = await read()

      return verdict(
        {
          tabs: initial.tabs === 4,
          activeTab:
            initial.activeTabState.includes('已启用') && initial.activeTabState.includes('2 个'),
          seededRows: initial.rows === 2 && initial.openRows === 2,
          headers:
            initial.headers.includes('开放') &&
            initial.headers.includes('模型 ID') &&
            initial.headers.includes('显示名'),
          rowLabels: initial.labels.includes('模型 ID') && initial.labels.includes('上下文窗口'),
          seededBaseUrl: initial.baseUrl.includes('127.0.0.1') && initial.baseUrl.endsWith('/v1'),
          keySaved: initial.keyState === '已保存' && initial.keyError === '',
          defaultModel: initial.defaultModel === 'verify-model-1',
          protocols: initial.protocols === 2,
          unspecifiedEffort: initial.reasoningText === '未指定（按 auto）',
          noDirtyOnLoad: initial.dirty === '',
          mergedNotReplaced:
            fetched.rows === 3 && fetched.openRows === 2 && fetched.message.includes('新增 1 个'),
          mergedCount: fetched.count.includes('已开放 2 / 共 3'),
          bulkToggle: allOpen.openRows === 3 && allClosed.openRows === 0,
          emptyRowFlagged: added.rows === 4 && added.rowError.includes('不能为空'),
          duplicateFlagged: duplicated.rowError.includes('重复'),
          duplicateDirty: duplicated.dirty !== '',
          saveBlockedByClient: blocked.error.includes('模型 ID'),
          imagegenEmpty: imagegen.empty !== '' && imagegen.rows === 0,
          imagegenSaveBlocked: imagegenBlocked.error.includes('Base URL'),
          // 切回语言模型：草稿仍在（3 行，含拉取新增的未开放条目）
          restoredLlm: restored.rows === 3 && restored.dirty !== '',
        },
        {
          initial,
          fetched,
          allOpen,
          allClosed,
          added,
          duplicated,
          blocked,
          imagegen,
          imagegenBlocked,
          restored,
        },
        ['官方模型：拉取合并不替换 / 全开全关 / 行内校验 / 前端拦截（截图可核对）'],
      )
    },
  },

  // ── 26b. 官方 TTS：三协议 + 语气指令 / 合成语言透传与回读 ──
  {
    name: 'official-tts',
    async run(ctx) {
      await fresh(ctx, { hash: '#/admin', expect: '[data-panel="admin-page"]' })
      await ctx.page.click('[data-action="official.tab-tts"]')
      await ctx.page.waitForSelector('.official-models-empty', { timeout: TIMEOUT })

      const read = () =>
        ctx.page.evaluate(() => {
          const type = document.querySelector('[data-field="official.type"]')
          const language = document.querySelector('[data-field="official.model-language"]')
          const row = document.querySelector('[data-field="official.model-row"]')
          const valueOf = (selector) => document.querySelector(selector)?.value ?? ''
          return {
            protocols: type === null ? 0 : type.querySelectorAll('option').length,
            type: type?.value ?? '',
            rows: document.querySelectorAll('[data-field="official.model-row"]').length,
            languageVisible: language !== null,
            languageDisabled: language === null ? null : language.disabled,
            languageValue: language?.value ?? '',
            modelId: valueOf('[data-field="official.model-id"]'),
            voice: valueOf('input[aria-label="音色"]'),
            instructions: valueOf('[data-field="official.model-instructions"]'),
            hint:
              document.querySelector('[data-field="official.tts-hint"]')?.textContent?.trim() ?? '',
            message:
              document.querySelector('[data-field="official.message"]')?.textContent?.trim() ?? '',
            error:
              document.querySelector('[data-field="official.error"]')?.textContent?.trim() ?? '',
            row: row === null ? null : (row.textContent?.trim() ?? ''),
          }
        })

      const initial = await read()

      // openai-compat：语言列存在但禁用（协议没有语言参数）
      await ctx.page.click('[data-action="official.add-model"]')
      const openaiRow = await waitForTraceState(read, (state) => state.rows === 1)

      // 切到 Qwen-Audio-TTS：语言列启用
      await ctx.page.select('[data-field="official.type"]', 'dashscope-audio')
      const audio = await waitForTraceState(
        read,
        (state) => state.languageVisible && state.languageDisabled === false,
      )

      const idInput = await ctx.page.$('[data-field="official.model-id"]')
      if (idInput === null) throw new Error('新增的 TTS 模型行没有 ID 输入框')
      await idInput.type('qwen3-tts-flash')
      const voiceInput = await ctx.page.$('input[aria-label="音色"]')
      if (voiceInput === null) throw new Error('TTS 行没有音色输入框')
      await voiceInput.type('Cherry')
      const instructions = await ctx.page.$('[data-field="official.model-instructions"]')
      if (instructions === null) throw new Error('TTS 行没有语气指令输入框')
      await instructions.type('温柔地朗读')
      await ctx.page.select('[data-field="official.model-language"]', 'en')

      await ctx.page.click('[data-action="official.save"]')
      const saved = await waitForTraceState(
        read,
        (state) => state.message.includes('已保存') || state.error !== '',
      )

      // 刷新后回读：服务端归一 + 管理端回填闭环
      await ctx.page.reload({ waitUntil: 'domcontentloaded' })
      await ctx.page.waitForSelector('[data-action="official.tab-tts"]', { timeout: TIMEOUT })
      await ctx.page.click('[data-action="official.tab-tts"]')
      const restored = await waitForTraceState(
        read,
        (state) => state.rows === 1 && state.modelId !== '',
      )

      return verdict(
        {
          protocols: initial.protocols === 3,
          openaiDefault: initial.type === 'openai-compat' && initial.hint.includes('没有合成语言'),
          openaiLanguageDisabled: openaiRow.languageVisible && openaiRow.languageDisabled === true,
          audioLanguageEnabled: audio.languageVisible && audio.languageDisabled === false,
          audioHint: audio.hint.includes('Qwen-Audio-TTS'),
          saved: saved.error === '' && saved.message.includes('已保存'),
          restored:
            restored.modelId === 'qwen3-tts-flash' &&
            restored.voice === 'Cherry' &&
            restored.instructions === '温柔地朗读' &&
            restored.languageValue === 'en',
        },
        { initial, openaiRow, audio, saved, restored },
        ['官方 TTS：三协议 / 字段按协议显隐 / 语气指令与合成语言保存回读'],
      )
    },
  },

  // ── 26b. 用量：普通用户视图与折线图画布 + 「最近请求」每页 15 条的分页 ──
  {
    name: 'usage',
    async run(ctx) {
      await fresh(ctx, { hash: '#/usage', expect: '[data-panel="usage-page"]' })
      await ctx.page.waitForSelector('[data-field="usage.chart"] canvas', { timeout: TIMEOUT })
      // 夹具：run.mjs 灌了 20 条真实用量（15 条一页 → 2 页）
      await ctx.page.waitForSelector('[data-field="usage.recent-row"]', { timeout: TIMEOUT })
      const reading = await ctx.page.evaluate(() => ({
        page: document.querySelectorAll('[data-panel="usage-page"]').length,
        cards: document.querySelectorAll('.usage-card').length,
        canvas: document.querySelectorAll('[data-field="usage.chart"] canvas').length,
        userFilter: document.querySelectorAll('input[aria-label="用户 ID"]').length,
      }))
      const readPager = () =>
        ctx.page.evaluate(() => ({
          rows: document.querySelectorAll('[data-field="usage.recent-row"]').length,
          label:
            document.querySelector('[data-field="usage.page-label"]')?.textContent?.trim() ?? '',
          total:
            document.querySelector('[data-field="usage.recent-total"]')?.textContent?.trim() ?? '',
          prevDisabled: document.querySelector('[data-action="usage.page-prev"]')?.disabled ?? null,
          nextDisabled: document.querySelector('[data-action="usage.page-next"]')?.disabled ?? null,
        }))
      const waitPage = (expected) =>
        ctx.page.waitForFunction(
          (target) =>
            (document.querySelector('[data-field="usage.page-label"]')?.textContent ?? '').includes(
              target,
            ),
          { timeout: TIMEOUT },
          expected,
        )

      const first = await readPager()
      await ctx.page.click('[data-action="usage.page-next"]')
      await waitPage('2 / 2')
      const second = await readPager()
      await ctx.page.click('[data-action="usage.page-prev"]')
      await waitPage('1 / 2')
      const back = await readPager()

      // 分页条在长表下方：单独截一张滚到底的画面供肉眼核对，再把页面滚回顶部，
      // 让场景结束时的标准截图仍是「KPI 卡 + 折线图」那一屏
      await ctx.page.evaluate(() => {
        document.querySelector('[data-field="usage.pager"]')?.scrollIntoView({ block: 'end' })
      })
      const pagerShot = join(ctx.outDir, `usage-pager-${ctx.theme}.png`)
      await ctx.page.screenshot({ path: pagerShot, fullPage: false }).catch(() => undefined)
      await ctx.page.evaluate(() => window.scrollTo({ top: 0 }))

      return verdict(
        {
          page: reading.page === 1,
          // 2026-10-07 重构：主卡（区间总计）+ 输入 / 输出 / 缓存命中三张分项卡
          cards: reading.cards === 4,
          chart: reading.canvas === 1,
          adminFilter: reading.userFilter === 1,
          // 分页口径：一页 15 条，共 20 条 → 2 页；第 2 页 5 条
          firstPageRows: first.rows === 15,
          firstPageLabel: first.label.includes('1 / 2'),
          pagedTotal: first.total.includes('20'),
          firstPageEdge: first.prevDisabled === true && first.nextDisabled === false,
          secondPageRows: second.rows === 5,
          secondPageEdge: second.prevDisabled === false && second.nextDisabled === true,
          backToFirst: back.rows === 15 && back.label.includes('1 / 2'),
        },
        { reading, first, second, back },
        ['用量页分页：15 条一页，共 20 条夹具 → 2 页（截图可核对翻页前后）'],
      )
    },
  },

  // ── 26z. 项目工作区：浏览客户端文件夹 → 新建子目录 → 添加并选项目 → 项目下建会话 ──
  {
    name: 'project-workspace',
    async run(ctx) {
      await fresh(ctx)
      await ctx.page.waitForSelector('[data-action="rail.add-project"]', { timeout: TIMEOUT })
      const initial = await ctx.page.evaluate(() => ({
        groups: document.querySelectorAll('[data-field="rail.project-group"]').length,
        hasProjectPlus: document.querySelector('[data-action="rail.project-new"]') !== null,
        hasProjectChip: document.querySelector('[data-field="chat.project"]') !== null,
        workspaceVisible: (() => {
          const node = document.querySelector('[data-field="rail.workspace"]')
          const rect = node?.getBoundingClientRect()
          return rect !== null && rect !== undefined && rect.width > 0 && rect.height > 40
        })(),
      }))

      // 从左栏「添加项目」打开弹窗：默认列出桩机 D:\ 下的子目录
      await ctx.page.click('[data-action="rail.add-project"]')
      await ctx.page.waitForSelector('[data-panel="project-picker"] .dir-row', {
        timeout: TIMEOUT,
      })
      await ctx.page.waitForFunction(
        () => {
          const node = document.querySelector('[data-panel="project-picker"]')
          return node !== null && Number(getComputedStyle(node).opacity) >= 0.99
        },
        { timeout: TIMEOUT },
      )
      const browseInitial = await ctx.page.evaluate(() => ({
        open: document.querySelectorAll('[data-panel="project-picker"]').length,
        dirs: document.querySelectorAll('[data-panel="project-picker"] .dir-row').length,
        path: document.querySelector('[data-field="project-picker.path"]')?.value ?? '',
      }))
      await ctx.page
        .screenshot({
          path: join(ctx.outDir, `project-picker-dialog-${ctx.theme}.png`),
          fullPage: false,
        })
        .catch(() => undefined)

      // 点进 Projects 目录，新建子文件夹 `FreshProject` 并直接选用
      await ctx.page.evaluate(() => {
        const rows = [...document.querySelectorAll('[data-action="project-picker.enter-dir"]')]
        const target = rows.find((el) => el.getAttribute('data-dir-path') === 'D:\\Projects')
        if (target) target.click()
      })
      await ctx.page.waitForFunction(
        (expected) =>
          document.querySelector('[data-field="project-picker.path"]')?.value === expected,
        { timeout: TIMEOUT },
        'D:\\Projects',
      )
      await ctx.page.click('[data-action="project-picker.toggle-mkdir"]')
      await ctx.page.type('[data-field="project-picker.mkdir-name"]', 'FreshProject')
      const mkdirSince = ctx.stub.mark()
      await ctx.page.click('[data-action="project-picker.mkdir-submit"]')
      const mkdirCmd = await ctx.stub.waitForCommand('project.mkdir', {
        since: mkdirSince,
        timeout: 4000,
      })
      const addCmd = await ctx.stub.waitForCommand('project.add', {
        since: mkdirSince,
        timeout: 4000,
      })

      // 弹窗选用新项目后关闭：空态显示已预选该项目，再点「新建远程会话」即在该项目下建会话
      await ctx.page.waitForFunction(
        () => document.querySelector('[data-panel="project-picker"]') === null,
        { timeout: TIMEOUT },
      )
      await ctx.page.waitForSelector('[data-field="console.pending-project"]', { timeout: TIMEOUT })
      await ctx.page.click('[data-action="console.new-session"]')
      await ctx.page.waitForSelector('[data-field="chat.project"]', { timeout: TIMEOUT })
      await ctx.page.waitForFunction(
        (expected) =>
          (document.querySelector('[data-field="chat.project"] .chip-label')?.textContent ?? '') ===
          expected,
        { timeout: TIMEOUT },
        'FreshProject',
      )
      const newSessionId = await ctx.page
        .$eval('.thread', (el) => el.getAttribute('data-session-id') ?? '')
        .catch(() => '')
      const boundNewProjectId = ctx.stub.projectBySession.get(newSessionId) ?? ''

      // 在输入卡切到已有项目「课堂资料」：验证会话内改绑
      await ctx.page.click('[data-field="chat.project"]')
      await ctx.page.waitForSelector('[data-field="chat.project-menu"]', { timeout: TIMEOUT })
      const switchSince = ctx.stub.mark()
      await ctx.page.click('[data-field="chat.project-option"][data-project-id="proj-1"]')
      const switchCmd = await ctx.stub.waitForCommand('session.setProject', {
        since: switchSince,
        timeout: 4000,
      })
      await ctx.page.waitForFunction(
        () =>
          (document.querySelector('[data-field="chat.project"] .chip-label')?.textContent ?? '') ===
          '课堂资料',
        { timeout: TIMEOUT },
      )

      // 最后点左栏「课堂资料」组头的 +，验证在该项目下直接新建会话
      await ctx.page.click('[data-project-plus="proj-1"]')
      await ctx.page.waitForFunction(
        () =>
          (document.querySelector('[data-field="chat.project"] .chip-label')?.textContent ?? '') ===
          '课堂资料',
        { timeout: TIMEOUT },
      )
      const sessionId = await ctx.page
        .$eval('.thread', (el) => el.getAttribute('data-session-id') ?? '')
        .catch(() => '')

      return verdict(
        {
          initialGroups: initial.groups >= 2,
          workspaceVisible: initial.workspaceVisible,
          hasProjectPlus: initial.hasProjectPlus,
          browseOpened: browseInitial.open === 1 && browseInitial.dirs >= 2,
          mkdirSent:
            mkdirCmd !== null &&
            mkdirCmd.name === 'FreshProject' &&
            mkdirCmd.parent === 'D:\\Projects',
          addSent:
            addCmd !== null &&
            typeof addCmd.root === 'string' &&
            addCmd.root.includes('FreshProject'),
          autoBoundNewProject: sessionId !== '',
          boundInitialProject: ctx.stub.projectBySession.get(sessionId) === 'proj-1',
          boundNewProjectBeforeSwitch: boundNewProjectId !== '' && boundNewProjectId !== 'proj-1',
          switchedProject: switchCmd !== null && switchCmd.projectId === 'proj-1',
        },
        { initial, browseInitial, mkdirCmd, addCmd, switchCmd, sessionId },
      )
    },
  },

  // ── 27. 右栏「会话管理」：会话行 + 权限 / 项目下拉 ──
  {
    name: 'panel-sessions',
    async run(ctx) {
      await fresh(ctx)
      await ctx.page.click('[data-action="panel.tab-sessions"]')
      // 首拉要么出行、要么出 panel.error（SPA 的「WS 未就绪就首拉」竞态会落进后者）
      await ctx.page.waitForFunction(
        () =>
          document.querySelector('[data-field="panel.session-row"]') !== null ||
          document.querySelector('[data-field="panel.error"]') !== null,
        { timeout: TIMEOUT },
      )
      const reading = await ctx.page.evaluate(() => ({
        rows: document.querySelectorAll('[data-field="panel.session-row"]').length,
        permission: document.querySelectorAll('select[data-field="panel.permission"]').length,
        project: document.querySelectorAll('select[data-field="panel.project"]').length,
        projectOptions: document.querySelectorAll('[data-field="panel.project"] option').length,
        panelError: document.querySelector('[data-field="panel.error"]')?.textContent?.trim() ?? '',
        wsChip: document.querySelector('[data-field="shell.ws"]')?.textContent?.trim() ?? '',
        sessionIds: [...document.querySelectorAll('[data-field="panel.session-row"]')].map(
          (row) => /center-[0-9a-zA-Z]+/.exec(row.textContent)?.[0] ?? '',
        ),
      }))
      return verdict(
        {
          rows: reading.rows >= 1,
          permissionSelect: reading.permission >= 1,
          projectSelect: reading.project >= 1,
          // 首拉不许报错（这里**不点刷新** —— 点刷新就是替应用兜底，缺陷会被永久藏住）
          noPanelError: reading.panelError === '',
        },
        { reading },
      )
    },
  },

  // ── 28. 右栏「模型」：三枚下拉 + 切模型真的发 llm.switch ──
  {
    name: 'panel-model',
    async run(ctx) {
      await fresh(ctx)
      await ctx.page.click('[data-action="panel.tab-llm"]')
      await ctx.page.waitForSelector('[data-field="panel.provider"]', { timeout: TIMEOUT })
      // 等配置切片就位（`config.get` 回执 → remoteLlm 非空 → 模型下拉有候选）；
      // 若首拉竞态命中，等待会落在 panel.error 上而不是白等 10s
      await ctx.page.waitForFunction(
        () => {
          const select = document.querySelector('[data-field="panel.model"]')
          return (
            (select !== null && !select.disabled && select.options.length >= 2) ||
            document.querySelector('[data-field="panel.error"]') !== null
          )
        },
        { timeout: TIMEOUT },
      )
      const before = await ctx.page.evaluate(() => {
        const model = document.querySelector('[data-field="panel.model"]')
        return {
          provider: document.querySelectorAll('[data-field="panel.provider"]').length,
          model: document.querySelectorAll('[data-field="panel.model"]').length,
          effort: document.querySelectorAll('[data-field="panel.effort"]').length,
          modelValue: model?.value ?? '',
          modelDisabled: model?.disabled ?? null,
          modelOptions: model === null ? [] : [...model.options].map((option) => option.value),
          activeProvider: document.querySelector('[data-field="panel.provider"]')?.value ?? '',
          panelError:
            document.querySelector('[data-field="panel.error"]')?.textContent?.trim() ?? '',
        }
      })
      const configLoaded = !before.modelDisabled && before.modelOptions.includes('aurora-test-2')
      let switched = null
      if (configLoaded) {
        const since = ctx.stub.mark()
        await ctx.page.select('[data-field="panel.model"]', 'aurora-test-2')
        switched = await ctx.stub.waitForCommand('llm.switch', { since, timeout: 4000 })
      }
      return verdict(
        {
          provider: before.provider >= 1,
          model: before.model >= 1,
          effort: before.effort >= 1,
          configLoaded,
          switchCommand: switched !== null,
          switchModel: switched !== null && switched.model === 'aurora-test-2',
        },
        { before, switched, switchAttempted: configLoaded },
      )
    },
  },

  // ── 29. 右栏「远程配置」：模式按钮 + agent.tools 开关发 config.update ──
  {
    name: 'panel-config',
    async run(ctx) {
      await fresh(ctx)
      await ctx.page.click('[data-action="panel.tab-config"]')
      await ctx.page.waitForSelector('[data-action="panel.mode-classroom"]', { timeout: TIMEOUT })
      const modeButtons = await ctx.page.evaluate(() => ({
        count: document.querySelectorAll('[data-action^="panel.mode-"]').length,
        classroom: document.querySelectorAll('[data-action="panel.mode-classroom"]').length,
        switches: document.querySelectorAll('[data-switch]').length,
        enabledChecked:
          document.querySelector('[data-switch="agent.tools.enabled"]')?.checked ?? null,
      }))
      const since = ctx.stub.mark()
      await ctx.page.click('[data-switch="agent.tools.enabled"]')
      const update = await ctx.stub.waitForCommand('config.update', { since, timeout: 4000 })
      const patch = update === null ? null : (update.patch ?? null)
      return verdict(
        {
          modeClassroom: modeButtons.classroom >= 1,
          switchPresent: modeButtons.switches >= 1,
          configUpdateSent: update !== null,
          exactPath:
            patch !== null && Object.prototype.hasOwnProperty.call(patch, 'agent.tools.enabled'),
          toggledToFalse: patch !== null && patch['agent.tools.enabled'] === false,
        },
        { modeButtons, update },
      )
    },
  },

  // ── 30. 主题：body 背景必须等于 Center 工作区令牌在该主题下的解析值 ──
  {
    name: 'theme-dark',
    theme: 'dark',
    async run(ctx) {
      return themeCheck(ctx, 'dark')
    },
  },
  {
    name: 'theme-light',
    theme: 'light',
    async run(ctx) {
      return themeCheck(ctx, 'light')
    },
  },

  // ── 31. 会话管理面板要能滚（会话一多，最后一条必须够得着） ──
  {
    name: 'panel-sessions-scroll',
    async run(ctx) {
      // 先把会话列表撑到 24 条：两条夹具 + 22 条占位（见 fixtureSessionList(count)）
      ctx.stub.setSessionCount(24)
      await fresh(ctx)
      await ctx.page.click('[data-action="panel.tab-sessions"]')
      await ensurePanelSessions(ctx.page)
      await ctx.page.waitForFunction(
        () => document.querySelectorAll('[data-field="panel.session-row"]').length >= 20,
        { timeout: TIMEOUT },
      )
      // 可见性一律相对**被裁剪的祖先**（右侧抽屉）：拿面板体自己的盒子比是恒真的假判据 ——
      // 面板体在被裁之前能长到 3380px，"最后一行落在 body 盒子里"毫无信息量（首版实测如此）。
      const sampleScroll = () =>
        ctx.page.evaluate(() => {
          const body = document.querySelector('[data-panel="panel.sessions"]')
          const drawer = document.querySelector('[data-field="panel-container"]')
          if (body === null) return null
          const rows = [...body.querySelectorAll('[data-field="panel.session-row"]')]
          const last = rows[rows.length - 1]
          const clip = (drawer ?? body).getBoundingClientRect()
          const lastBox = last?.getBoundingClientRect()
          return {
            rows: rows.length,
            clientHeight: body.clientHeight,
            scrollHeight: body.scrollHeight,
            scrollTop: Math.round(body.scrollTop),
            overflowY: getComputedStyle(body).overflowY,
            clipHeight: Math.round(clip.height),
            lastBottom: lastBox === undefined ? null : Math.round(lastBox.bottom),
            clipBottom: Math.round(clip.bottom),
            lastVisibleInClip:
              lastBox === undefined
                ? null
                : lastBox.bottom <= clip.bottom + 1 && lastBox.top >= clip.top - 1,
          }
        })
      const before = await sampleScroll()
      // 滚到底（真实用户是滚轮/拖滚条；这里直接挪 scrollTop 读事实）
      await ctx.page.evaluate(() => {
        const body = document.querySelector('[data-panel="panel.sessions"]')
        if (body !== null) body.scrollTop = body.scrollHeight
      })
      await sleep(200)
      const after = await sampleScroll()
      ctx.stub.setSessionCount(2)
      return verdict(
        {
          rowsRendered: (before?.rows ?? 0) >= 20,
          // 关键：容器必须真的可滚（内容高 > 可视高 + overflow 允许滚动）
          scrollable:
            before !== null &&
            ['auto', 'scroll'].includes(before.overflowY) &&
            before.scrollHeight > before.clientHeight,
          scrollTopMoves: (after?.scrollTop ?? 0) > 0,
          // 滚到底后最后一行必须真的落在抽屉可见区内（用户"够不着"的就是这一条）
          lastRowReachable: after?.lastVisibleInClip === true,
        },
        { before, after },
        [
          '用户报「会话管理无法滚动」：面板体原本没有 flex/min-height/overflow 三件套，' +
            '内容被外层 overflow: hidden 裁掉且滚不动 —— 这条场景把它钉住。',
        ],
      )
    },
  },

  // ── 32. 折叠的轨迹必须能手动展开（点开后能再收起） ──
  {
    name: 'trace-toggle-folded',
    async run(ctx) {
      await fresh(ctx)
      await openFixtureSession(ctx)
      // 造一条**已收尾**的助手消息（思考 + 工具 + 正文）→ 收尾自动折叠
      ctx.stub.sendEvent(FIXTURE_OPEN_SESSION_ID, {
        type: 'reasoning',
        messageId: 'm-fold',
        round: 0,
        delta: '先读课表，再按科目分组。',
      })
      await sleep(120)
      ctx.stub.sendEvent(FIXTURE_OPEN_SESSION_ID, {
        type: 'tool',
        messageId: 'm-fold',
        round: 0,
        call: {
          id: 't-fold',
          name: 'read_file',
          state: 'success',
          input: { path: 'D:/课表.md' },
          outputSummary: '已读取',
        },
      })
      await sleep(120)
      ctx.stub.sendEvent(FIXTURE_OPEN_SESSION_ID, {
        type: 'text',
        messageId: 'm-fold',
        round: 0,
        delta: '整理完了。',
      })
      await sleep(120)
      ctx.stub.sendEvent(FIXTURE_OPEN_SESSION_ID, { type: 'done' })
      const head = '[data-action="chat.trace-toggle"]'
      // 先等收尾真的落定（`chat.trace-live` 变成 `chat.trace` = streaming 已被观察为 false），
      // 再考"手动展开/收起"这件事本身 —— 否则展开失败与折叠慢一拍会混在一起说不清
      await ctx.page.waitForFunction(
        () => document.querySelectorAll('[data-field="chat.trace"]').length === 1,
        { timeout: TIMEOUT },
      )
      await ctx.page.waitForSelector(head, { timeout: TIMEOUT })
      /** 读当前轨迹状态：不硬等，状态没变就让读数说话（超时也带读数回报告） */
      const readTrace = () =>
        ctx.page.evaluate(() => {
          const trace = document.querySelector('[data-field="chat.trace"]')
          const clip = trace?.querySelector('.trace-clip')
          return {
            expanded:
              trace
                ?.querySelector('[data-action="chat.trace-toggle"]')
                ?.getAttribute('aria-expanded') ?? null,
            clipHeight:
              clip === null || clip === undefined
                ? null
                : Math.round(clip.getBoundingClientRect().height),
            thinkingVisible: (trace?.querySelector('.thinking') ?? null) !== null,
            toolVisible: (trace?.querySelector('.tool-card') ?? null) !== null,
          }
        })
      // ⚠️ 状态机看 `aria-expanded`，**几何量必须等过渡走完**再量：轨迹容器是
      // `grid-template-rows: 0fr ↔ 1fr` 的 250ms 过渡，属性先变、高度后到 ——
      // 首版在属性变化那一刻量 clipHeight，读到的永远是中间值（93px），把"已折叠"判成没折。
      const settle = async (predicate) => {
        const reading = await waitForTraceState(readTrace, predicate)
        await sleep(400)
        return { ...reading, ...(await readTrace()) }
      }
      const collapsed = await settle((state) => state.expanded === 'false')
      // 点击展开（用户的真实路径）
      await ctx.page.click(head)
      const expanded = await settle((state) => state.expanded === 'true')
      // 再点一次收回：展开 / 收起两个方向都要真的生效
      await ctx.page.click(head)
      const recollapsed = await settle((state) => state.expanded === 'false')
      return verdict(
        {
          collapsedAfterDone: collapsed.expanded === 'false' && (collapsed.clipHeight ?? 99) <= 1,
          expandsOnClick:
            expanded.expanded === 'true' &&
            (expanded.clipHeight ?? 0) > 40 &&
            (expanded.clipHeight ?? 0) > (collapsed.clipHeight ?? 0) + 30,
          showsThinkingAndTools: expanded.thinkingVisible && expanded.toolVisible,
          collapsesAgain: recollapsed.expanded === 'false' && (recollapsed.clipHeight ?? 99) <= 1,
        },
        { collapsed, expanded, recollapsed },
        [
          '用户报「无法展开 Agent 折叠起来的对话」：展开状态用了普通 Set（Vue 不追踪），' +
            'toggle 改了状态却不重渲染 —— 这条场景把「点开能展开、再点能收回」两侧都钉住。',
        ],
      )
    },
  },

  // ── 31. 移动端单栏：设备栏是离屏抽屉 ──
  {
    name: 'mobile-single-column',
    viewport: 'mobile',
    async run(ctx) {
      await fresh(ctx)
      const railOf = () =>
        ctx.page.evaluate(() => {
          const rail = document.querySelector('[data-field="rail-container"]')
          if (rail === null) return null
          const rect = rail.getBoundingClientRect()
          const style = getComputedStyle(rail)
          return {
            left: Math.round(rect.left),
            width: Math.round(rect.width),
            opacity: style.opacity,
            pointerEvents: style.pointerEvents,
            transform: style.transform,
          }
        })
      const settledClosed = await ctx.page
        .waitForFunction(
          () => {
            const rail = document.querySelector('[data-field="rail-container"]')
            return rail !== null && getComputedStyle(rail).opacity === '0'
          },
          { timeout: 3000 },
        )
        .then(() => true)
        .catch(() => false)
      const hidden = await railOf()
      let clickPath = ''
      const button = await ctx.page.evaluate(() => {
        const node = document.querySelector('[data-action="console.open-rail-mobile"]')
        if (node === null) return null
        const rect = node.getBoundingClientRect()
        return {
          h: Math.round(rect.height),
          w: Math.round(rect.width),
          text: node.textContent.trim(),
        }
      })
      await ctx.page.click('[data-action="console.open-rail-mobile"]')
      await ctx.page
        .waitForFunction(
          () =>
            getComputedStyle(document.querySelector('[data-field="rail-container"]')).opacity ===
            '1',
          {
            timeout: 3000,
          },
        )
        .catch(() => undefined)
      const shown = await railOf()
      // 抽屉底色必须不透明（用户报「二级菜单透明无底色」）：移动端抽屉浮在消息流上，
      // 身后只有半透明 scrim —— 半透明填充令牌（--fill-1）会把底下消息透出来。
      // 量 computed background-color 的 alpha：抽屉开着才量（收起态读数无意义）。
      const drawerBg = await ctx.page.evaluate(() => {
        const node = document.querySelector('[data-field="rail-container"]')
        if (node === null) return null
        return getComputedStyle(node).backgroundColor
      })
      // 抽屉内容的可见/可点必须在**抽屉还开着**的这一刻量：会话一建出来抽屉就自动收起，
      // 那时外层 `pointer-events: none` 会继承到内层（读出来恒为 false —— 这是本探针
      // 第一版真实踩到的坑：量的是"收起后的展开体"）。
      const drawerContent = await ctx.page.evaluate(() => {
        const inner = document.querySelector('[data-panel="rail"]')
        if (inner === null) return null
        const style = getComputedStyle(inner)
        return {
          opacity: style.opacity,
          pointerEvents: style.pointerEvents,
          position: style.position,
        }
      })
      // 抽屉打开的这一刻抓一张（内容是否真的可见，只有图能一眼看出）；带主题后缀，
      // 免得两轮主题互相覆盖同一张图
      const drawerShot = join(ctx.outDir, `mobile-single-column-drawer-${ctx.theme}.png`)
      await ctx.page.screenshot({ path: drawerShot, fullPage: false }).catch(() => undefined)
      // 抽屉里点「新建会话」：移动端也要能真正建出会话（顺带验证打开会话后抽屉自动收起）
      // 先量一下这枚按钮的**命中事实**（位置 / 是否在视口内 / 该点上真正接事件的是谁）：
      // 坐标点按拿不到的话要能区分"被遮住"与"不在视口内"，否则只剩一句 TimeoutError
      const hit = await ctx.page.evaluate(() => {
        const node = document.querySelector('[data-action="rail.new-session"]')
        if (node === null) return null
        const rect = node.getBoundingClientRect()
        const x = rect.left + rect.width / 2
        const y = rect.top + rect.height / 2
        const top = document.elementFromPoint(x, y)
        const list = document.querySelector('.rail-list')
        const rails = [
          ...document.querySelectorAll('[data-field="rail-container"], [data-panel="rail"]'),
        ].map((node) => {
          const box = node.getBoundingClientRect()
          const style = getComputedStyle(node)
          return {
            className: String(node.className),
            rect: {
              left: Math.round(box.left),
              top: Math.round(box.top),
              w: Math.round(box.width),
              h: Math.round(box.height),
            },
            overflow: `${style.overflowX}/${style.overflowY}`,
            opacity: style.opacity,
            pointerEvents: style.pointerEvents,
            position: style.position,
          }
        })
        return {
          rect: {
            left: Math.round(rect.left),
            top: Math.round(rect.top),
            w: Math.round(rect.width),
            h: Math.round(rect.height),
          },
          viewport: { w: window.innerWidth, h: window.innerHeight },
          inViewport:
            rect.top >= 0 &&
            rect.bottom <= window.innerHeight &&
            rect.left >= 0 &&
            rect.right <= window.innerWidth,
          topElement:
            top === null
              ? null
              : `${top.tagName}.${String(top.className)}[${top.getAttribute('data-action') ?? ''}]`,
          topIsButton: top === node || (top !== null && node.contains(top)),
          stack: document
            .elementsFromPoint(x, y)
            .map((item) => `${item.tagName}.${String(item.className)}`),
          rails,
          listBox:
            list === null
              ? null
              : {
                  clientH: list.clientHeight,
                  scrollH: list.scrollHeight,
                  clientW: list.clientWidth,
                  scrollW: list.scrollWidth,
                },
        }
      })
      if (hit !== null && hit.topIsButton) {
        await ctx.page.click('[data-action="rail.new-session"]')
        clickPath = 'coordinate'
      } else if (hit !== null) {
        // 坐标点按拿不到：交给应用自己的事件（读数里保留"为什么坐标点按没走）
        await ctx.page.evaluate(() =>
          document.querySelector('[data-action="rail.new-session"]').click(),
        )
        clickPath = 'js-fallback'
      }
      // 要么出会话视图、要么空态里给出 createError —— 直接等 chat.messages 会把
      // "命令失败"这类原因丢进一句无信息量的 TimeoutError 里
      await ctx.page.waitForFunction(
        () =>
          document.querySelector('[data-field="chat.messages"]') !== null ||
          document.querySelector('.err') !== null,
        { timeout: TIMEOUT },
      )
      await sleep(400)
      const afterCreate = await ctx.page.evaluate(() => ({
        drawerOpen: document.querySelector('.rail.drawer-open') !== null,
        messages: document.querySelectorAll('[data-field="chat.messages"]').length,
        mobileTabs: document.querySelectorAll('.mobile-tabs').length,
        tabsHeight: Math.round(
          document.querySelector('.mobile-tabs')?.getBoundingClientRect().height ?? 0,
        ),
        createError: document.querySelector('.err')?.textContent?.trim() ?? '',
      }))

      /*
       * 窄屏输入卡（2026-10-18，docs/07 §2.3）：三枚芯片 + 麦克风 + 发送必须
       * ① 全在图卡内、② 两两不相交、③ 权限档位文案不被截断。
       * 判据只看**矩形**（"量矩形不量存在"）：存在性在窄屏是恒真的。
       */
      await ctx.page.waitForSelector('[data-field="chat.permission"]', { timeout: TIMEOUT })
      const composer = await ctx.page.evaluate(() => {
        const box = document.querySelector('.composer-box')
        if (box === null) return null
        const boxRect = box.getBoundingClientRect()
        const nodes = []
        for (const field of ['chat.permission', 'chat.model', 'chat.reasoningEffort', 'chat.mic']) {
          const node = document.querySelector(`[data-field="${field}"]`)
          if (node !== null) nodes.push({ name: field, node })
        }
        const send = document.querySelector('[data-action="chat.send"]')
        if (send !== null) nodes.push({ name: 'chat.send', node: send })
        const rects = nodes.map(({ name, node }) => {
          const rect = node.getBoundingClientRect()
          return {
            name,
            left: rect.left,
            right: rect.right,
            top: rect.top,
            bottom: rect.bottom,
            w: Math.round(rect.width),
            h: Math.round(rect.height),
            insideCard:
              rect.left >= boxRect.left - 1 &&
              rect.right <= boxRect.right + 1 &&
              rect.top >= boxRect.top - 1 &&
              rect.bottom <= boxRect.bottom + 1,
          }
        })
        const overlaps = []
        for (let i = 0; i < rects.length; i += 1) {
          for (let j = i + 1; j < rects.length; j += 1) {
            const a = rects[i]
            const b = rects[j]
            if (
              a.left < b.right - 0.5 &&
              b.left < a.right - 0.5 &&
              a.top < b.bottom - 0.5 &&
              b.top < a.bottom - 0.5
            ) {
              overlaps.push(`${a.name} × ${b.name}`)
            }
          }
        }
        const label = document.querySelector('[data-field="chat.permission"] .chip-label')
        return {
          box: {
            left: Math.round(boxRect.left),
            right: Math.round(boxRect.right),
            top: Math.round(boxRect.top),
            bottom: Math.round(boxRect.bottom),
            w: Math.round(boxRect.width),
          },
          rects,
          overlaps,
          permissionLabel: label?.textContent?.trim() ?? '',
          labelTruncated: label === null ? true : label.scrollWidth > label.clientWidth + 1,
        }
      })

      // 权限浮层在手机上必须完整落在视口内、且底边在整张输入卡上方；Esc 关掉不留场
      let permissionFlyout = null
      if (composer !== null) {
        await ctx.page.click('[data-field="chat.permission"]')
        await ctx.page
          .waitForSelector('[data-field="chat.permission-menu"]', { timeout: 3000 })
          .catch(() => undefined)
        // 入场过渡期间 transform 会把矩形整体下移 8px —— 等动画结束再量（否则 aboveCard 假红）
        await ctx.page
          .waitForFunction(
            () => {
              const menu = document.querySelector('[data-field="chat.permission-menu"]')
              if (menu === null) return false
              const transform = getComputedStyle(menu).transform
              return transform === 'none' || transform === ''
            },
            { timeout: 3000 },
          )
          .catch(() => undefined)
        permissionFlyout = await ctx.page.evaluate(() => {
          const box = document.querySelector('.composer-box')
          const menu = document.querySelector('[data-field="chat.permission-menu"]')
          if (box === null || menu === null) return null
          const boxRect = box.getBoundingClientRect()
          const rect = menu.getBoundingClientRect()
          return {
            left: Math.round(rect.left),
            right: Math.round(rect.right),
            top: Math.round(rect.top),
            bottom: Math.round(rect.bottom),
            aboveCard: rect.bottom <= boxRect.top + 1,
            inViewport:
              rect.left >= 0 &&
              rect.right <= window.innerWidth + 0.5 &&
              rect.top >= 0 &&
              rect.bottom <= window.innerHeight + 0.5,
          }
        })
        await ctx.page.keyboard.press('Escape').catch(() => undefined)
      }

      return verdict(
        {
          offCanvasWhenClosed:
            settledClosed &&
            hidden !== null &&
            (hidden.left < 0 || Number(hidden.opacity) === 0) &&
            hidden.pointerEvents === 'none',
          toggleButton: button !== null && button.h >= 39.5,
          drawerOpens: shown !== null && Number(shown.opacity) === 1,
          // 「透明无底色」回归防线：抽屉底色必须完全不透明（rgb 无第四位 alpha 或 alpha === 1）
          drawerOpaque:
            drawerBg !== null &&
            (drawerBg.startsWith('rgb(') || drawerBg.includes(', 1)')) &&
            !drawerBg.includes('rgba('),
          sessionCreatedInDrawer: afterCreate.messages === 1,
          drawerAutoClosed: afterCreate.drawerOpen === false,
          // 打开抽屉后，里面的设备列表必须真的可见可点（这里的读数是"内层 ClientRail 根节点"）
          drawerContentInteractive:
            drawerContent !== null &&
            Number(drawerContent.opacity) > 0 &&
            drawerContent.pointerEvents !== 'none',
          // 2026-10-18：窄屏输入卡三类几何断言（见上方 composer 段）
          composerControlsInsideCard:
            composer !== null &&
            composer.rects.length >= 4 &&
            composer.rects.every((rect) => rect.insideCard),
          composerControlsDontOverlap: composer !== null && composer.overlaps.length === 0,
          permissionLabelIntact:
            composer !== null &&
            composer.permissionLabel.length >= 2 &&
            composer.labelTruncated === false,
          permissionFlyoutAboveCard: permissionFlyout !== null && permissionFlyout.aboveCard,
          permissionFlyoutInViewport: permissionFlyout !== null && permissionFlyout.inViewport,
        },
        {
          hidden,
          settledClosed,
          button,
          shown,
          afterCreate,
          hit,
          drawerContent,
          drawerBg,
          clickPath,
          drawerShot,
          composer,
          permissionFlyout,
          notes: ['移动端：移动标签栏被 grid 行高拉伸成巨型胶囊（tabsHeight 读数 + 截图可核对）'],
        },
      )
    },
  },
  // ── 33b. 移动工作台：底部导航贴底 / KPI 卡堆叠 / 表格卡片化 / 控制台让位（本轮） ──
  {
    name: 'mobile-workbench',
    viewport: 'mobile',
    async run(ctx) {
      // 1. 用量页：底部导航真的 fixed 贴住视口底，KPI 四卡纵向堆叠，快捷 chips 在
      await fresh(ctx, { hash: '#/usage', expect: '[data-panel="usage-page"]' })
      await ctx.page.waitForSelector('[data-field="usage.chart"] canvas', { timeout: TIMEOUT })
      const usage = await ctx.page.evaluate(() => {
        const nav = document.querySelector('.wb-bottom-nav')
        const rect = nav === null ? null : nav.getBoundingClientRect()
        const style = nav === null ? null : getComputedStyle(nav)
        const cards = [...document.querySelectorAll('.usage-card')].map((card) => {
          const box = card.getBoundingClientRect()
          return { w: Math.round(box.width), h: Math.round(box.height) }
        })
        const chips = [...document.querySelectorAll('.usage-quick-chip')].map((chip) =>
          chip.textContent.trim(),
        )
        const mainPad = getComputedStyle(document.querySelector('.workbench-main')).paddingBottom
        return {
          nav:
            nav === null || rect === null
              ? null
              : {
                  h: Math.round(rect.height),
                  bottom: Math.round(rect.bottom),
                  viewportH: window.innerHeight,
                  pinned: Math.abs(rect.bottom - window.innerHeight) <= 2,
                  position: style.position,
                  display: style.display,
                },
          cards,
          chips,
          mainPad,
        }
      })
      const workbenchShot = join(ctx.outDir, `mobile-workbench-${ctx.theme}.png`)
      await ctx.page.screenshot({ path: workbenchShot, fullPage: false }).catch(() => undefined)

      // 2. 管理页：表格卡片化 —— thead 隐藏、td 带字段名（卡片化是 opt-in，管理页开了）
      await fresh(ctx, { hash: '#/admin', expect: '[data-panel="admin-page"]' })
      await ctx.page.waitForSelector('[data-panel="admin-users"]', { timeout: TIMEOUT })
      const admin = await ctx.page.evaluate(() => {
        const thead = document.querySelector('[data-panel="admin-users"] thead')
        const labeled = document.querySelectorAll('[data-panel="admin-users"] td[data-label]')
        const first = document.querySelector('[data-panel="admin-users"] td[data-label]')
        return {
          theadHidden: thead === null || getComputedStyle(thead).display === 'none',
          labeledCells: labeled.length,
          firstLabel: first?.getAttribute('data-label') ?? '',
        }
      })

      // 2b. 官方模型表同样卡片化（同一个全局 .ui-table--cards 口径，td 必须带 data-label）
      await ctx.page.waitForSelector('[data-field="official.models-table"]', { timeout: TIMEOUT })
      const official = await ctx.page.evaluate(() => {
        const thead = document.querySelector('[data-field="official.models-table"] thead')
        const labeled = document.querySelectorAll(
          '[data-field="official.models-table"] td[data-label]',
        )
        const first = labeled[0]
        return {
          panel: document.querySelectorAll('[data-panel="official-models"]').length,
          theadHidden: thead === null || getComputedStyle(thead).display === 'none',
          labeledCells: labeled.length,
          firstLabel: first?.getAttribute('data-label') ?? '',
        }
      })

      // 3. 控制台页：底部导航让位（v-if 摘除，不与自带的移动标签栏叠两层）
      await fresh(ctx)
      const consoleRoute = await ctx.page.evaluate(() => ({
        bottomNavGone: document.querySelector('.wb-bottom-nav') === null,
        mobileTabs: document.querySelectorAll('.mobile-tabs').length,
      }))

      return verdict(
        {
          navPinned:
            usage.nav !== null &&
            usage.nav.pinned &&
            usage.nav.position === 'fixed' &&
            usage.nav.h >= 44,
          kpiCardsStacked: usage.cards.length === 4 && usage.cards.every((card) => card.h > 0),
          quickChips: usage.chips.length === 3,
          mainPadReserved: Number.parseFloat(usage.mainPad) >= 56,
          adminTheadHidden: admin.theadHidden,
          adminLabeledCells: admin.labeledCells >= 4 && admin.firstLabel !== '',
          officialTheadHidden: official.panel === 1 && official.theadHidden,
          officialLabeledCells: official.labeledCells >= 5 && official.firstLabel !== '',
          consoleBottomNavGone: consoleRoute.bottomNavGone,
          consoleMobileTabsKept: consoleRoute.mobileTabs === 1,
        },
        { usage, admin, official, consoleRoute },
        [
          '移动端工作台：底部导航 / KPI 堆叠 / 表格卡片化（含官方模型表）/ 控制台让位（截图可核对）',
        ],
      )
    },
  },
  // ── 34. 会话行模型下拉：显示生效模型并真的发 session.setModel（本轮 docs/06 §3） ──
  {
    name: 'panel-session-model',
    async run(ctx) {
      await fresh(ctx)
      await ensurePanelSessions(ctx.page)
      // 等配置切片就位：会话行的候选来自「生效 provider 的 modelList」，
      // 而它只能从 `config.get` 的脱敏回执拿到（与「模型」页签同一条链）。
      await ctx.page.waitForFunction(
        () => {
          const select = document.querySelector('[data-field="panel.session-model"]')
          return (
            (select !== null && !select.disabled && select.options.length >= 2) ||
            document.querySelector('[data-field="panel.error"]') !== null
          )
        },
        { timeout: TIMEOUT },
      )
      const before = await ctx.page.evaluate(() => {
        const selects = [...document.querySelectorAll('[data-field="panel.session-model"]')]
        const first = selects[0]
        return {
          count: selects.length,
          value: first?.value ?? '',
          firstOption: first?.options?.[0]?.textContent?.trim() ?? '',
          options: first === undefined ? [] : [...first.options].map((option) => option.value),
          panelError:
            document.querySelector('[data-field="panel.error"]')?.textContent?.trim() ?? '',
        }
      })
      // 「跟随全局（<全局模型>）」：未覆盖的会话必须显示这一条，而不是空白
      const followGlobal = before.value === '' && /^跟随全局/.test(before.firstOption)
      const candidates = before.options.includes('aurora-test-2')

      let sent = null
      if (candidates) {
        const since = ctx.stub.mark()
        await ctx.page.select('[data-field="panel.session-model"]', 'aurora-test-2')
        sent = await ctx.stub.waitForCommand('session.setModel', { since, timeout: 4000 })
      }
      // 成功后网页端乐观更新该行的 llm（session.list 的刷新会兜底）→ 下拉值应变成新模型
      const after = await ctx.page.evaluate(
        () => document.querySelector('[data-field="panel.session-model"]')?.value ?? '',
      )
      return verdict(
        {
          perRowSelect: before.count >= 1,
          followGlobalOption: followGlobal,
          candidatesFromProvider: candidates,
          commandSent: sent !== null,
          commandModel: sent !== null && sent.model === 'aurora-test-2',
          commandProvider: sent !== null && sent.providerId === 'p1',
          valueApplied: after === 'aurora-test-2',
        },
        { before, sent, after, followGlobal },
      )
    },
  },

  // ── 34b. 输入卡三枚浮层：同锚点 / 同宽 / 互斥 / 选择命令（2026-10-18） ──
  {
    name: 'composer-pickers',
    async run(ctx) {
      await fresh(ctx)
      await openFixtureSession(ctx)
      await ctx.page.waitForSelector('[data-field="chat.permission"]', { timeout: TIMEOUT })

      // 触发器必须是**按钮**（原生 `<select>` 做不出图标 + 标签 + 箭头的芯片观感）
      const triggerTags = await ctx.page.evaluate(() =>
        ['chat.permission', 'chat.model', 'chat.reasoningEffort', 'chat.project'].map(
          (field) => document.querySelector(`[data-field="${field}"]`)?.tagName ?? '',
        ),
      )

      const MENU_FIELDS = [
        'chat.permission-menu',
        'chat.model-menu',
        'chat.effort-menu',
        'chat.project-menu',
      ]

      /**
       * 等某一层**入场动画跑完**、且其它层都已从 DOM 消失，再读几何。
       *
       * 为什么必须等：`.composer-menu` 用 `rise` 过渡，入场那 250ms 里
       * `transform: translateY(8px)` 会被 `getBoundingClientRect()` 算进去 —— 探针在
       * 动画中途量，就会把"浮层贴在卡上方"读成"浮层压进卡片 8px"。
       */
      const waitMenuSettled = async (menuField) => {
        const settled = await ctx.page
          .waitForFunction(
            (field) => {
              const menu = document.querySelector(`[data-field="${field}"]`)
              if (menu === null) return false
              const transform = getComputedStyle(menu).transform
              const others = [
                'chat.permission-menu',
                'chat.model-menu',
                'chat.effort-menu',
                'chat.project-menu',
              ].filter(
                (name) =>
                  name !== field && document.querySelector(`[data-field="${name}"]`) !== null,
              )
              return (transform === 'none' || transform === '') && others.length === 0
            },
            { timeout: 3000 },
            menuField,
          )
          .then(() => true)
          .catch(() => false)
        return settled
      }

      /** 等三层都从 DOM 消失（选完一档后的收尾；离场是瞬时的，正常一两帧） */
      const waitMenusClosed = () =>
        ctx.page
          .waitForFunction(
            (fields) =>
              fields.every((name) => document.querySelector(`[data-field="${name}"]`) === null),
            { timeout: 3000 },
            MENU_FIELDS,
          )
          .then(() => true)
          .catch(() => false)

      /**
       * 打开某一层并读几何：
       * - `openMenus`：同一时刻**还有哪几层在 DOM 里**（互斥的判据，不是"当前层在不在"）；
       * - `left` / `width`：三层必须同锚点同宽（都来自 `.composer-flyout` 的共享令牌）；
       * - `aboveCard`：底边在**整张输入卡**上方（不能压住工具行 / 缩略图条）；
       * - `inViewport`：不被裁到视口外（`max-width: 100%` + 内部滚动兜底）。
       */
      const probeMenu = async (triggerField, menuField) => {
        await ctx.page.click(`[data-field="${triggerField}"]`)
        await ctx.page.waitForSelector(`[data-field="${menuField}"]`, { timeout: TIMEOUT })
        const settled = await waitMenuSettled(menuField)
        const reading = await ctx.page.evaluate((field) => {
          const box = document.querySelector('.composer-box')
          const menu = document.querySelector(`[data-field="${field}"]`)
          const triggerField =
            field === 'chat.effort-menu'
              ? 'chat.reasoningEffort'
              : field === 'chat.project-menu'
                ? 'chat.project'
                : field.replace('-menu', '')
          const trigger = document.querySelector(`[data-field="${triggerField}"]`)
          const boxRect = box === null ? null : box.getBoundingClientRect()
          const triggerRect = trigger === null ? null : trigger.getBoundingClientRect()
          const rect = menu === null ? null : menu.getBoundingClientRect()
          const style = menu === null ? null : getComputedStyle(menu)
          const openMenus = [
            'chat.permission-menu',
            'chat.model-menu',
            'chat.effort-menu',
            'chat.project-menu',
          ].filter((name) => document.querySelector(`[data-field="${name}"]`) !== null)
          // 2026-10-18 用户口径：浮层横向贴住自己的触发按钮；靠右时按卡右缘夹取。
          const expectedLeft =
            rect === null || triggerRect === null || boxRect === null
              ? null
              : Math.min(triggerRect.left, boxRect.right - rect.width)
          return {
            openMenus,
            left: rect === null ? -1 : Math.round(rect.left),
            width: rect === null ? -1 : Math.round(rect.width),
            top: rect === null ? -1 : Math.round(rect.top),
            right: rect === null ? -1 : Math.round(rect.right),
            bottom: rect === null ? -1 : Math.round(rect.bottom),
            triggerLeft: triggerRect === null ? -1 : Math.round(triggerRect.left),
            expectedLeft: expectedLeft === null ? -1 : Math.round(expectedLeft),
            triggerAligned: expectedLeft !== null && Math.abs(rect.left - expectedLeft) <= 1.5,
            position: style === null ? '' : style.position,
            zIndex: style === null ? '' : style.zIndex,
            aboveCard: rect !== null && boxRect !== null && rect.bottom <= boxRect.top + 1,
            inViewport:
              rect !== null &&
              rect.left >= 0 &&
              rect.right <= window.innerWidth + 0.5 &&
              rect.top >= 0 &&
              rect.bottom <= window.innerHeight + 0.5,
            items: menu === null ? 0 : menu.querySelectorAll('[role="menuitemradio"]').length,
          }
        }, menuField)
        return { ...reading, settled }
      }

      const permissionMenu = await probeMenu('chat.permission', 'chat.permission-menu')
      // 权限三档：只读 / 变更前确认 / 完全权限（auto 档的锚点是 `-full`，沿用桌面端命名）
      const permissionItems = await ctx.page.evaluate(() =>
        ['readonly', 'confirm', 'full'].map(
          (name) => document.querySelectorAll(`[data-field="chat.permission-mode-${name}"]`).length,
        ),
      )
      // 模型浮层打开时会补拉 `config.get`（`remoteLlm` 还没到时）；等候选落位
      const modelMenu = await probeMenu('chat.model', 'chat.model-menu')
      await ctx.page.waitForFunction(
        () =>
          document.querySelector('[data-field="chat.model-option"]') !== null ||
          document.querySelector('[data-field="chat.model-menu"] .menu-empty') !== null,
        { timeout: TIMEOUT },
      )
      const modelMenuReading = await ctx.page.evaluate(() => ({
        options: [...document.querySelectorAll('[data-field="chat.model-option"]')].map((node) => ({
          providerId: node.getAttribute('data-provider-id'),
          model: node.getAttribute('data-model'),
        })),
        followGlobal: document.querySelectorAll('[data-field="chat.model-follow-global"]').length,
      }))
      const effortMenu = await probeMenu('chat.reasoningEffort', 'chat.effort-menu')
      const effortItems = await ctx.page.evaluate(() =>
        ['auto', 'low', 'medium', 'high'].map(
          (level) => document.querySelectorAll(`[data-field="chat.effort-${level}"]`).length,
        ),
      )

      // 1) 思考等级 → llm.switch（客户端全局值）
      const effortSince = ctx.stub.mark()
      await ctx.page.click('[data-field="chat.effort-high"]')
      const effortCmd = await ctx.stub.waitForCommand('llm.switch', {
        since: effortSince,
        timeout: 4000,
      })
      const effortMenuClosed = await waitMenusClosed()
      const projectMenu = await probeMenu('chat.project', 'chat.project-menu')
      await ctx.page.keyboard.press('Escape')
      await waitMenusClosed()

      // 2) 权限 → session.setPermission（会话级覆盖）
      await ctx.page.click('[data-field="chat.permission"]')
      await waitMenuSettled('chat.permission-menu')
      const permissionSince = ctx.stub.mark()
      await ctx.page.click('[data-field="chat.permission-mode-readonly"]')
      const permissionCmd = await ctx.stub.waitForCommand('session.setPermission', {
        since: permissionSince,
        timeout: 4000,
      })
      const permissionMenuClosed = await waitMenusClosed()

      // 3) 模型 → session.setModel（选项带 data-provider-id / data-model）
      await ctx.page.click('[data-field="chat.model"]')
      await waitMenuSettled('chat.model-menu')
      await ctx.page.waitForFunction(
        () => document.querySelector('[data-field="chat.model-option"]') !== null,
        { timeout: TIMEOUT },
      )
      const modelSince = ctx.stub.mark()
      const modelChoice = await ctx.page.evaluate(() => {
        const node =
          document.querySelector('[data-field="chat.model-option"][data-model="aurora-test-2"]') ??
          document.querySelector('[data-field="chat.model-option"]')
        if (node === null) return null
        const choice = {
          providerId: node.getAttribute('data-provider-id'),
          model: node.getAttribute('data-model'),
        }
        node.click()
        return choice
      })
      const modelCmd = await ctx.stub.waitForCommand('session.setModel', {
        since: modelSince,
        timeout: 4000,
      })
      const modelMenuClosed = await waitMenusClosed()
      // 4) 项目 → session.setProject（会话级项目绑定）
      await ctx.page.click('[data-field="chat.project"]')
      await waitMenuSettled('chat.project-menu')
      const projectSince = ctx.stub.mark()
      await ctx.page.click('[data-field="chat.project-option"][data-project-id="proj-2"]')
      const projectCmd = await ctx.stub.waitForCommand('session.setProject', {
        since: projectSince,
        timeout: 4000,
      })
      const projectMenuClosed = await waitMenusClosed()
      const projectLabel = await ctx.page
        .waitForFunction(
          () =>
            (
              document.querySelector('[data-field="chat.project"] .chip-label')?.textContent ?? ''
            ).trim(),
          { timeout: 3000 },
        )
        .then((handle) => handle.jsonValue())
        .catch(() => '')
      // 芯片文案跟着会话摘要的乐观更新变（只改会话，不动客户端全局）
      await ctx.page
        .waitForFunction(
          () =>
            (
              document.querySelector('[data-field="chat.permission"] .chip-label')?.textContent ??
              ''
            ).trim() === '只读' &&
            (
              document.querySelector('[data-field="chat.model"] .chip-label')?.textContent ?? ''
            ).trim() === 'aurora-test-2',
          { timeout: 3000 },
        )
        .catch(() => undefined)
      const afterPick = await ctx.page.evaluate(() => ({
        permissionMenu: document.querySelectorAll('[data-field="chat.permission-menu"]').length,
        modelMenu: document.querySelectorAll('[data-field="chat.model-menu"]').length,
        effortMenu: document.querySelectorAll('[data-field="chat.effort-menu"]').length,
        modelLabel:
          document.querySelector('[data-field="chat.model"] .chip-label')?.textContent?.trim() ??
          '',
        permissionLabel:
          document
            .querySelector('[data-field="chat.permission"] .chip-label')
            ?.textContent?.trim() ?? '',
      }))

      const sameWidth =
        permissionMenu.width > 0 &&
        permissionMenu.width === modelMenu.width &&
        modelMenu.width === effortMenu.width &&
        effortMenu.width === projectMenu.width
      const triggerAligned =
        permissionMenu.triggerAligned === true &&
        modelMenu.triggerAligned === true &&
        effortMenu.triggerAligned === true &&
        projectMenu.triggerAligned === true

      return verdict(
        {
          triggersAreButtons: triggerTags.every((tag) => tag === 'BUTTON'),
          permissionMenuExclusive:
            permissionMenu.openMenus.length === 1 &&
            permissionMenu.openMenus[0] === 'chat.permission-menu',
          modelMenuExclusive:
            modelMenu.openMenus.length === 1 && modelMenu.openMenus[0] === 'chat.model-menu',
          effortMenuExclusive:
            effortMenu.openMenus.length === 1 && effortMenu.openMenus[0] === 'chat.effort-menu',
          projectMenuExclusive:
            projectMenu.openMenus.length === 1 && projectMenu.openMenus[0] === 'chat.project-menu',
          projectSwitchCmd: projectCmd !== null && projectCmd.projectId === 'proj-2',
          projectMenuClosed: projectMenuClosed && projectLabel === '个人项目',
          projectAboveCard: projectMenu.aboveCard && projectMenu.inViewport,
          triggerAligned,
          sameWidth: sameWidth,
          sharedPositionAndLayer:
            permissionMenu.position === 'absolute' &&
            modelMenu.position === 'absolute' &&
            effortMenu.position === 'absolute' &&
            permissionMenu.zIndex === modelMenu.zIndex &&
            modelMenu.zIndex === effortMenu.zIndex &&
            permissionMenu.zIndex !== 'auto',
          aboveInputCard: permissionMenu.aboveCard && modelMenu.aboveCard && effortMenu.aboveCard,
          insideViewport:
            permissionMenu.inViewport && modelMenu.inViewport && effortMenu.inViewport,
          menusSettled:
            permissionMenu.settled === true &&
            modelMenu.settled === true &&
            effortMenu.settled === true,
          permissionOptions: permissionItems.every((count) => count === 1),
          modelOptions: modelMenuReading.followGlobal === 1 && modelMenuReading.options.length >= 2,
          effortOptions: effortItems.every((count) => count === 1),
          permissionCommand: permissionCmd !== null && permissionCmd.permissionMode === 'readonly',
          modelCommand:
            modelCmd !== null &&
            modelCmd.model === (modelChoice?.model ?? '') &&
            modelCmd.providerId === (modelChoice?.providerId ?? ''),
          effortCommand: effortCmd !== null && effortCmd.reasoningEffort === 'high',
          menuClosedAfterPick:
            effortMenuClosed &&
            permissionMenuClosed &&
            modelMenuClosed &&
            afterPick.permissionMenu === 0 &&
            afterPick.modelMenu === 0 &&
            afterPick.effortMenu === 0,
          // 选择后芯片文案跟着变（会话摘要的乐观更新）
          modelLabelApplied: afterPick.modelLabel.includes(String(modelChoice?.model ?? '—')),
          permissionLabelApplied: afterPick.permissionLabel === '只读',
        },
        {
          triggerTags,
          permissionMenu,
          modelMenu,
          effortMenu,
          permissionItems,
          modelMenuReading,
          effortItems,
          modelChoice,
          permissionCmd,
          modelCmd,
          effortCmd,
          afterPick,
        },
      )
    },
  },

  // ── 34c. 粘贴图片 → 缩略图 → 随消息上传 → 移除（2026-10-18，docs/12 §5） ──
  {
    name: 'composer-paste',
    async run(ctx) {
      await fresh(ctx)
      await openFixtureSession(ctx)
      await ctx.page.waitForSelector('[data-field="chat.composer-input"]', { timeout: TIMEOUT })

      /**
       * 在页面里合成一次真实的 paste 事件（DataTransfer 装一张 PNG）。
       *
       * 优先 `new ClipboardEvent('paste', { clipboardData })`；Edge/Chromium 若忽略
       * 构造参数里的 clipboardData（读出来是 null），退回同页面可用的做法：
       * 造一个普通 `Event` + `defineProperty(clipboardData)` 再 dispatch —— 两条路
       * 都**真的进组件的 paste 处理器**，不是绕过它直接调上传。
       */
      const pastePng = () =>
        ctx.page.evaluate((base64) => {
          const textarea = document.querySelector('[data-field="chat.composer-input"]')
          if (textarea === null) return { dispatched: false, mode: 'no-textarea', prevented: false }
          const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0))
          const file = new File([bytes], 'paste-verify.png', { type: 'image/png' })
          const data = new DataTransfer()
          data.items.add(file)
          let mode = 'constructor'
          let event = null
          try {
            event = new ClipboardEvent('paste', {
              bubbles: true,
              cancelable: true,
              clipboardData: data,
            })
          } catch {
            event = null
          }
          if (
            event === null ||
            event.clipboardData === null ||
            event.clipboardData.items.length === 0
          ) {
            mode = 'define-property'
            event = new Event('paste', { bubbles: true, cancelable: true })
            Object.defineProperty(event, 'clipboardData', { value: data })
          }
          textarea.focus()
          const notPrevented = textarea.dispatchEvent(event)
          return { dispatched: true, mode, prevented: !notPrevented }
        }, PASTE_PNG_BASE64)

      const pasted = await pastePng()
      const uploaded = await ctx.page
        .waitForFunction(
          () => {
            const item = document.querySelector('[data-field="chat.attachment"]')
            return item !== null && !item.classList.contains('uploading')
          },
          { timeout: TIMEOUT },
        )
        .then(() => true)
        .catch(() => false)

      const layout = await ctx.page.evaluate(() => {
        const box = document.querySelector('.composer-box')
        const strip = document.querySelector('[data-field="chat.attachments"]')
        const item = document.querySelector('[data-field="chat.attachment"]')
        const thumb = document.querySelector('[data-field="chat.attachment-thumb"]')
        const input = document.querySelector('[data-field="chat.composer-input"]')
        const boxRect = box === null ? null : box.getBoundingClientRect()
        const stripRect = strip === null ? null : strip.getBoundingClientRect()
        const itemRect = item === null ? null : item.getBoundingClientRect()
        const thumbRect = thumb === null ? null : thumb.getBoundingClientRect()
        const inputRect = input === null ? null : input.getBoundingClientRect()
        return {
          count: document.querySelectorAll('[data-field="chat.attachment"]').length,
          removeCount: document.querySelectorAll('[data-field="chat.attachment-remove"]').length,
          src: thumb?.getAttribute('src') ?? '',
          naturalWidth: thumb instanceof HTMLImageElement ? thumb.naturalWidth : 0,
          item:
            itemRect === null
              ? null
              : { w: Math.round(itemRect.width), h: Math.round(itemRect.height) },
          thumb:
            thumbRect === null
              ? null
              : { w: Math.round(thumbRect.width), h: Math.round(thumbRect.height) },
          strip:
            stripRect === null
              ? null
              : { top: Math.round(stripRect.top), bottom: Math.round(stripRect.bottom) },
          input: inputRect === null ? null : { top: Math.round(inputRect.top) },
          box:
            boxRect === null
              ? null
              : {
                  left: Math.round(boxRect.left),
                  right: Math.round(boxRect.right),
                  top: Math.round(boxRect.top),
                },
          aboveInput:
            thumbRect !== null && inputRect !== null && thumbRect.bottom <= inputRect.top + 1,
          stripInCard:
            stripRect !== null &&
            boxRect !== null &&
            stripRect.left >= boxRect.left - 1 &&
            stripRect.right <= boxRect.right + 1 &&
            stripRect.top >= boxRect.top - 1,
        }
      })

      // 发送：命令体里必须带 1 个附件（服务器转发时补齐 name）
      const since = ctx.stub.mark()
      await ctx.page.type('[data-field="chat.composer-input"]', '看看这张图')
      const sendEnabled = await ctx.page.evaluate(() => {
        const send = document.querySelector('[data-action="chat.send"]')
        return send !== null && send.disabled === false
      })
      await ctx.page.click('[data-action="chat.send"]')
      const input = await ctx.stub.waitForInput({ since, timeout: 6000 })
      const clearedAfterSend = await ctx.page
        .waitForFunction(
          () => document.querySelectorAll('[data-field="chat.attachment"]').length === 0,
          { timeout: 4000 },
        )
        .then(() => true)
        .catch(() => false)

      // 移除路径：再粘一张 → 点右上角移除 → 缩略图消失
      const pastedAgain = await pastePng()
      const secondUploaded = await ctx.page
        .waitForFunction(
          () => {
            const item = document.querySelector('[data-field="chat.attachment"]')
            return item !== null && !item.classList.contains('uploading')
          },
          { timeout: TIMEOUT },
        )
        .then(() => true)
        .catch(() => false)
      const removed = await ctx.page.evaluate(() => {
        const button = document.querySelector('[data-field="chat.attachment-remove"]')
        if (button === null) return false
        button.click()
        return true
      })
      const removedGone = await ctx.page
        .waitForFunction(
          () => document.querySelectorAll('[data-field="chat.attachment"]').length === 0,
          { timeout: 4000 },
        )
        .then(() => true)
        .catch(() => false)

      const attachments = input === null ? [] : input.attachments
      const first = attachments[0] ?? null

      return verdict(
        {
          pasteHandlerReached: pasted.dispatched && pasted.prevented,
          thumbnailRendered:
            uploaded &&
            layout.count === 1 &&
            layout.src.startsWith('blob:') &&
            layout.naturalWidth > 0,
          thumbnailInCardAboveInput: layout.aboveInput && layout.stripInCard,
          thumbnailSize: layout.item !== null && layout.item.w === 56 && layout.item.h === 56,
          removeButtonPresent: layout.removeCount === 1,
          sendEnabledBeforeUpload: sendEnabled,
          sendCarriesAttachment: first !== null,
          attachmentName: first !== null && first.name === 'paste-verify.png',
          attachmentFileId: first !== null && first.fileId !== '',
          textSent: input !== null && input.text.includes('看看这张图'),
          clearedAfterSend,
          removedByButton: removed && secondUploaded && removedGone,
        },
        { pasted, layout, input, clearedAfterSend, pastedAgain, secondUploaded, removedGone },
      )
    },
  },

  // ── 35. 提问卡进会话流 + 客户端结算后立即收起（本轮 docs/12 §5） ──
  {
    name: 'ask-in-stream',
    async run(ctx) {
      await fresh(ctx)
      // 打开夹具会话：这条提问的目标会话就是它 —— 卡应该出现在**流内**，
      // 而不是顶部待办栏（同一张卡不重复出现，见 PendingBar 的过滤规则）。
      await openFixtureSession(ctx)
      ctx.stub.sendAsk(askRequest('ask-stream-1'))
      await ctx.page.waitForSelector('[data-field="chat.ask-user-card"]', { timeout: TIMEOUT })

      const inStream = await ctx.page.evaluate(() => ({
        cards: document.querySelectorAll('[data-field="chat.ask-user-card"]').length,
        inThread: document.querySelectorAll('.thread [data-field="chat.ask-user-card"]').length,
        pendingBar: document.querySelectorAll('[data-panel="pending-bar"]').length,
        options: document.querySelectorAll('[data-action="chat.ask-option"]').length,
        progress: document.querySelectorAll('.ask-card .progress').length,
      }))

      // 客户端本地作答 → 服务器广播 ask.settled → 卡片原地切成只读
      ctx.stub.sendAskSettled({
        requestId: 'ask-stream-1',
        sessionId: FIXTURE_OPEN_SESSION_ID,
        outcome: 'answered',
        answers: ['科目资料文件夹'],
      })
      const settledVisible = await ctx.page
        .waitForSelector('[data-field="chat.ask-settled"]', { timeout: 3000 })
        .then(() => true)
        .catch(() => false)
      const after = await ctx.page.evaluate(() => ({
        settledLabel:
          document.querySelector('[data-field="chat.ask-settled"]')?.textContent?.trim() ?? '',
        answers: [...document.querySelectorAll('[data-field="chat.ask-answers"] .answer-chip')].map(
          (node) => node.textContent.trim(),
        ),
        // 只读卡不再渲染输入与按钮（留痕是"记录"，不是"待办"）
        inputs: document.querySelectorAll('[data-field="chat.ask-free"]').length,
        submit: document.querySelectorAll('[data-action="chat.ask-submit"]').length,
        cards: document.querySelectorAll('[data-field="chat.ask-user-card"]').length,
      }))
      return verdict(
        {
          cardInStream: inStream.cards === 1 && inStream.inThread === 1,
          notInPendingBar: inStream.pendingBar === 0,
          optionsRendered: inStream.options === 3,
          progressBar: inStream.progress === 1,
          settledShown: settledVisible && after.settledLabel === '已作答',
          answersKept: after.answers.includes('科目资料文件夹'),
          readOnlyAfterSettle: after.inputs === 0 && after.submit === 0,
          cardStaysAsRecord: after.cards === 1,
        },
        { inStream, after, settledLabel: after.settledLabel },
      )
    },
  },

  // ── 36. 文件页「发送到客户端」：选目标设备 → 发出 file.send（本轮 docs/12 §5） ──
  {
    name: 'files-send-to-client',
    async run(ctx) {
      await fresh(ctx)
      const uploaded = await ctx.stub.uploadFile({ name: '发给客户端.txt', content: 'fixture' })
      await ctx.page.evaluate(() => {
        window.location.hash = '#/files'
      })
      await ctx.page.waitForSelector('[data-panel="files-table"]', { timeout: TIMEOUT })

      const before = await ctx.page.evaluate(() => ({
        targets: document.querySelectorAll('[data-field="files.target-client"]').length,
        buttons: document.querySelectorAll('[data-action="files.send-to-client"]').length,
        sourceCell:
          document.querySelector('[data-field="files.source"]')?.textContent?.trim() ?? '',
      }))

      // 未选目标设备时按钮禁用（提示"先选设备"），选了之后才可点
      await ctx.page.select('[data-field="files.target-client"]', ctx.stub.clientId)
      const since = ctx.stub.mark()
      await ctx.page.click('[data-action="files.send-to-client"]')
      const sent = await ctx.stub.waitForCommand('file.send', { since, timeout: 4000 })
      // 客户端（桩机）回执后网页端给一条提示 —— 读 DOM 里出现过"已保存到客户端"即算送达
      const notice = await ctx.page
        .waitForFunction(() => (document.body.textContent ?? '').includes('已保存到客户端'), {
          timeout: 4000,
        })
        .then(() => true)
        .catch(() => false)

      return verdict(
        {
          targetPicker: before.targets === 1,
          sendButtons: before.buttons >= 1,
          sourceLabel: before.sourceCell === '客户端',
          commandSent: sent !== null,
          commandFileId: sent !== null && sent.fileId === uploaded.fileId,
          noticeShown: notice,
        },
        { before, sent, uploaded, notice },
      )
    },
  },

  {
    name: 'files-upload-mobile',
    viewport: 'mobile',
    async run(ctx) {
      const scenario = SCENARIOS.find((item) => item.name === 'files-upload-from-browser')
      const result = await scenario.run(ctx)
      const layout = await ctx.page.evaluate(() => {
        const button = document
          .querySelector('[data-action="files.upload"]')
          ?.getBoundingClientRect()
        return Boolean(button && button.width > 0 && button.left >= 0 && button.right <= innerWidth)
      })
      return verdict({ ...result.conditions, uploadButtonInViewport: layout }, { result })
    },
  },
  {
    name: 'files-upload-from-browser',
    async run(ctx) {
      await fresh(ctx)
      await ctx.page.evaluate(() => {
        window.location.hash = '#/files'
      })
      await ctx.page.waitForSelector('[data-action="files.upload"]', { timeout: TIMEOUT })
      const disabledBefore = await ctx.page.$eval(
        '[data-action="files.upload"]',
        (button) => button.disabled,
      )
      await ctx.page.select('[data-field="files.target-client"]', ctx.stub.clientId)
      // 强制中转：即使上一次场景把偏好留成局域网，这里也显式切回 relay。
      await ctx.page.click('[data-action="transfer-mode.relay"]')
      const since = ctx.stub.mark()
      await ctx.page.evaluate(() => {
        const input = document.querySelector('input[type="file"]')
        const selection = new DataTransfer()
        selection.items.add(
          new File(['browser upload fixture'], '网页发送.txt', { type: 'text/plain' }),
        )
        input.files = selection.files
        input.dispatchEvent(new Event('change', { bubbles: true }))
      })
      // 强制中转：不发起局域网协商（file.prepare 必须为 0 条）
      const preparedCount = ctx.stub.commandsSince(since, 'file.prepare').length
      const sent = await ctx.stub.waitForCommand('file.send', { since, timeout: 8000 })
      const completed = await ctx.page
        .waitForFunction(
          () =>
            (document.querySelector('[role="status"]')?.textContent ?? '').includes('Center 中转'),
          { timeout: TIMEOUT },
        )
        .then(() => true)
        .catch(() => false)
      const row = await ctx.page.evaluate(() =>
        [...document.querySelectorAll('[data-field="files.row"]')].some((item) =>
          item.textContent.includes('网页发送.txt'),
        ),
      )
      const forcedRelay = await ctx.page.evaluate(
        () =>
          document
            .querySelector('[data-action="transfer-mode.relay"]')
            ?.getAttribute('aria-pressed') === 'true',
      )
      return verdict(
        {
          disabledBefore,
          forcedRelay,
          noLanPrepare: preparedCount === 0,
          sent: sent?.name === '网页发送.txt',
          completed,
          row,
        },
        { preparedCount, sent, forcedRelay },
      )
    },
  },

  // ── 36b. 局域网模式失败：必须给出原因，且绝不回落中转（docs/12 §1） ──
  {
    name: 'files-transfer-lan-failure',
    async run(ctx) {
      await fresh(ctx)
      await ctx.page.evaluate(() => {
        window.location.hash = '#/files'
      })
      await ctx.page.waitForSelector('[data-action="files.upload"]', { timeout: TIMEOUT })
      await ctx.page.select('[data-field="files.target-client"]', ctx.stub.clientId)
      await ctx.page.click('[data-action="transfer-mode.lan"]')
      const since = ctx.stub.mark()
      await ctx.page.evaluate(() => {
        const input = document.querySelector('input[type="file"]')
        const selection = new DataTransfer()
        selection.items.add(new File(['lan fixture'], '局域网失败.txt', { type: 'text/plain' }))
        input.files = selection.files
        input.dispatchEvent(new Event('change', { bubbles: true }))
      })
      const prepared = await ctx.stub.waitForCommand('file.prepare', { since, timeout: 8000 })
      const reasonShown = await ctx.page
        .waitForFunction(
          () => (document.body.textContent ?? '').includes('没有可用的私网 IPv4 地址'),
          { timeout: TIMEOUT },
        )
        .then(() => true)
        .catch(() => false)
      const reading = await ctx.page.evaluate(() => ({
        forcedLan:
          document
            .querySelector('[data-action="transfer-mode.lan"]')
            ?.getAttribute('aria-pressed') === 'true',
        relayNotice: (document.body.textContent ?? '').includes('已通过Center 中转'),
      }))
      return verdict(
        {
          prepared: prepared !== null,
          reasonShown,
          forcedLan: reading.forcedLan,
          noRelayCommand: ctx.stub.commandsSince(since, 'file.send').length === 0,
          noRelayNotice: !reading.relayNotice,
        },
        { prepared, reading },
      )
    },
  },

  // ── 37. 对话图片：实时事件 → data URL 懒加载，且本地路径不外泄 ──
  {
    name: 'message-images-live',
    async run(ctx) {
      await fresh(ctx)
      await openFixtureSession(ctx)
      ctx.stub.sendEvent(FIXTURE_OPEN_SESSION_ID, {
        type: 'tool',
        messageId: 'm-image-live',
        round: 0,
        call: {
          id: 't-image-live',
          name: 'show_image',
          state: 'success',
          input: { path: 'D:/secret/proof.png', caption: '最终效果' },
          outputSummary: '已展示图片',
          displayImages: [
            { id: 'img-live-1', name: 'proof.png', mime: 'image/png', caption: '最终效果' },
          ],
        },
      })
      ctx.stub.sendEvent(FIXTURE_OPEN_SESSION_ID, {
        type: 'text',
        messageId: 'm-image-live',
        round: 0,
        delta: '图片已生成。',
      })
      ctx.stub.sendEvent(FIXTURE_OPEN_SESSION_ID, { type: 'done' })
      const selector = '[data-field="chat.display-images"] img'
      const loaded = await ctx.page
        .waitForFunction(
          (target) => {
            const image = document.querySelector(target)
            return image instanceof HTMLImageElement && image.complete && image.naturalWidth > 0
          },
          { timeout: TIMEOUT },
          selector,
        )
        .then(() => true)
        .catch(() => false)
      const reading = await ctx.page.evaluate((target) => {
        const image = document.querySelector(target)
        const text = document.body.textContent ?? ''
        const trace = document.querySelector('.assistant-body .trace')
        const markdown = document.querySelector('.assistant-body > [data-field="chat.markdown"]')
        return {
          count: document.querySelectorAll(target).length,
          naturalWidth: image instanceof HTMLImageElement ? image.naturalWidth : 0,
          caption: image?.closest('figure')?.querySelector('figcaption')?.textContent?.trim() ?? '',
          traceBeforeFinal:
            trace !== null &&
            markdown !== null &&
            trace.getBoundingClientRect().top <= markdown.getBoundingClientRect().top,
          finalBeforeImage:
            markdown !== null &&
            image !== null &&
            markdown.getBoundingClientRect().top <= image.getBoundingClientRect().top,
          duration: trace?.querySelector('.trace-duration')?.textContent?.trim() ?? '',
          leakedPath: text.includes('D:/secret/proof.png'),
        }
      }, selector)
      const readImage = await ctx.stub.waitForCommand('session.readImage', {
        timeout: 3000,
      })
      return verdict(
        {
          loaded,
          count: reading.count === 1,
          decoded: reading.naturalWidth > 0,
          caption: reading.caption === '最终效果',
          order: reading.traceBeforeFinal && reading.finalBeforeImage,
          totalDuration: reading.duration.includes('总用时'),
          commandSent: readImage?.imageId === 'img-live-1',
          noPathLeak: !reading.leakedPath,
        },
        { reading, readImage },
      )
    },
  },

  // ── 38. 对话图片历史回放：刷新后仍按 imageId 从客户端读取 ──
  {
    name: 'message-images-history',
    async run(ctx) {
      const history = fixtureHistoryMessages()
      history[1].toolCalls[0].displayImages = [
        { id: 'img-hist-1', name: 'report.png', mime: 'image/png', caption: '历史成果' },
      ]
      ctx.stub.history.set(FIXTURE_HISTORY_SESSION_ID, history)
      await fresh(ctx)
      await openFixtureSession(ctx, FIXTURE_HISTORY_SESSION_ID)
      const selector = '[data-field="chat.display-images"] img'
      const loaded = await ctx.page
        .waitForFunction(
          (target) => {
            const image = document.querySelector(target)
            return image instanceof HTMLImageElement && image.complete && image.naturalWidth > 0
          },
          { timeout: TIMEOUT },
          selector,
        )
        .then(() => true)
        .catch(() => false)
      const readImage = await ctx.stub.waitForCommand('session.readImage', {
        timeout: 3000,
      })
      return verdict(
        {
          loaded,
          imageId: readImage?.imageId === 'img-hist-1',
        },
        { readImage },
      )
    },
  },

  // ── 39. Center 官网字体：系统优先，不把约 24MB 的中文 TTF 拉进首屏 ──
  {
    name: 'font-system-performance',
    async run(ctx) {
      await fresh(ctx)
      const reading = await ctx.page.evaluate(async () => {
        await document.fonts.ready
        const ui = getComputedStyle(document.documentElement).getPropertyValue('--font-ui').trim()
        const mono = getComputedStyle(document.documentElement)
          .getPropertyValue('--font-mono')
          .trim()
        const harmonyLoaded = Array.from(document.fonts).filter(
          (font) => font.family.includes('HarmonyOS') && font.status === 'loaded',
        )
        const harmonyRequests = performance
          .getEntriesByType('resource')
          .filter((entry) => /HarmonyOS_Sans_SC_/i.test(entry.name))
        return {
          ui,
          mono,
          body: getComputedStyle(document.body).fontFamily,
          harmonyLoaded: harmonyLoaded.map((font) => font.family),
          harmonyRequests: harmonyRequests.map((entry) => entry.name),
        }
      })
      return verdict(
        {
          systemPriority:
            reading.ui.includes('Segoe UI Variable') && reading.ui.includes('system-ui'),
          monoPreserved: reading.mono.includes('Cascadia') || reading.mono.includes('monospace'),
          noHarmonyFace: reading.harmonyLoaded.length === 0,
          noCjkFontDownload: reading.harmonyRequests.length === 0,
        },
        { reading },
      )
    },
  },

  // ── 40. prefers-reduced-motion：共享兜底真的把过渡压到 1ms（本轮 docs/07 §5.3） ──
  {
    name: 'reduced-motion',
    async run(ctx) {
      await fresh(ctx)
      // 只保留 reduce 会**清掉** harness 设的 prefers-color-scheme，因此两个特征一起给
      await ctx.page.emulateMediaFeatures([
        { name: 'prefers-color-scheme', value: ctx.theme },
        { name: 'prefers-reduced-motion', value: 'reduce' },
      ])
      const reading = await ctx.page.evaluate(() => {
        const root = getComputedStyle(document.documentElement)
        const body = getComputedStyle(document.body)
        return {
          matches: window.matchMedia('(prefers-reduced-motion: reduce)').matches,
          durBase: root.getPropertyValue('--dur-base').trim(),
          durFast: root.getPropertyValue('--dur-fast').trim(),
          bodyTransition: body.transitionDuration,
          bodyAnimation: body.animationDuration,
        }
      })
      // 还原（同一主题下后续场景还要跑正常动效的判据）
      await ctx.page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: ctx.theme }])
      return verdict(
        {
          emulateApplied: reading.matches,
          tokensCollapsed: reading.durBase === '1ms' && reading.durFast === '1ms',
          // `* { transition-duration: 1ms !important }` 的兜底：body 上没有声明过渡也吃到了
          blanketTransition: reading.bodyTransition === '0.001s',
          blanketAnimation: reading.bodyAnimation === '0.001s',
        },
        { reading },
        ['time 场景只读令牌与计算值，不依赖观感：任一环失效都会让这四个读数至少一个不成立'],
      )
    },
  },
  // 公开市场：未登录也能浏览与下载（放在最后，场景本身会清 localStorage）
  {
    name: 'marketplace-public',
    async run(ctx) {
      await freshLoggedOut(ctx, {
        hash: '#/marketplace',
        expect: '[data-route="marketplace"]',
      })
      await ctx.page.waitForSelector('[data-plugin-id="com.example.hello"]', { timeout: TIMEOUT })
      const reading = await ctx.page.evaluate(() => {
        const card = document.querySelector('[data-plugin-id="com.example.hello"]')
        return {
          cards: document.querySelectorAll('[data-plugin-id]').length,
          downloadHref: card?.querySelector('a.download')?.getAttribute('href') ?? '',
          loginLink: document.querySelectorAll('[data-action="landing.login"]').length,
        }
      })
      return verdict(
        {
          cards: reading.cards >= 1,
          download: reading.downloadHref.includes('/api/plugins/com.example.hello/download'),
          publicShell: reading.loginLink >= 1,
        },
        { reading },
      )
    },
  },
]

/** 主题断言：body 背景 = `--center-workspace` 解析值，且 `prefers-color-scheme` 与预期一致 */
async function themeCheck(ctx, expected) {
  await fresh(ctx)
  const reading = await ctx.page.evaluate(() => {
    const token = getComputedStyle(document.documentElement)
      .getPropertyValue('--center-workspace')
      .trim()
    const probe = document.createElement('div')
    probe.style.backgroundColor = 'var(--center-workspace)'
    document.documentElement.appendChild(probe)
    const resolved = getComputedStyle(probe).backgroundColor
    probe.remove()
    return {
      token,
      resolved,
      bodyBackground: getComputedStyle(document.body).backgroundColor,
      colorScheme: getComputedStyle(document.documentElement).colorScheme,
      matchesLight: window.matchMedia('(prefers-color-scheme: light)').matches,
    }
  })
  return verdict(
    {
      tokenPresent: reading.token !== '',
      schemeApplied: reading.matchesLight === (expected === 'light'),
      bodyMatchesToken: reading.resolved === reading.bodyBackground,
    },
    { reading, expected },
  )
}

/** 场景名 → 是否属于本次选择（`--only` 用子串匹配，桌面端 harness 同款语义） */
export function scenarioMatches(name, selectors) {
  if (selectors.length === 0) return true
  return selectors.some((selector) => name.includes(selector))
}

export { sleep, TIMEOUT }
