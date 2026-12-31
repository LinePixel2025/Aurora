/* global process, Buffer */
/**
 * Aurora Center Web 的**视觉 + 行为验收 harness**（`pnpm --filter @aurora/center verify:web`）。
 *
 * 桌面端有一套 Electron 版核对工具（`apps/desktop/src/main/capture.ts`），Center 的网页 SPA
 * 没有任何"看得见它"的手段 —— 它是纯浏览器产物，只能在真浏览器里跑。本文件就是那一套：
 * 起**真实的服务器子进程** + 一台**桩客户端**（`stub-client.mjs`）+ `puppeteer-core` 驱动的
 * Edge/Chrome，把每条场景推到位后截图 + 读 DOM，最后写 `report.json` 并以退出码报成败
 * （与 capture.ts 同一口径：任何一条 `ok: false` → 退出码 2）。
 *
 * 为什么每样都"真的"：SPA 的行为由**三件事**共同决定 —— 服务器路由、客户端上报的数据、
 * 浏览器的渲染。任何一处用假的，验的就不是真实链路了；只有浏览器是真的、其余造假，
 * 得到的结论（"点击没反应"之类）无法区分是 SPA 坏了还是桩机没喂对。
 *
 * 开关（镜像桌面端的 `AURORA_CAPTURE*` 一族）：
 *   AURORA_CWEB_OUT=<dir>            报告与截图输出目录（默认 %TEMP%/aurora-cweb）
 *   AURORA_CWEB_ONLY=<子串>[,<子串>]  只跑匹配的场景名；特殊值 `failed` = 只重跑上次失败的
 *   AURORA_CWEB_THEME=dark|light     只跑一个主题（默认两个都跑，报告里场景名带 @light）
 *   AURORA_CWEB_VIEWPORT=mobile      只跑移动视口的场景（desktop = 只跑桌面）
 *   AURORA_CWEB_KEEP=1               跑完保留子服务器与临时数据目录（排障用）
 *   AURORA_CWEB_BROWSER=<exe>        指定浏览器可执行文件
 *
 * 夹具说明（2026-10-08）：整轮开跑前用**真实链路**灌 20 条 token 用量明细 —— 起一个假上游
 * （`/v1/models` + `/v1/chat/completions` 带 usage），给子服务器设一个临时
 * `AURORA_CENTER_SECRET`，管理员配好 llm 能力后用桩机自己的 client token 调 20 次网关。
 * 这样「用量页分页」「官方模型拉取」验的都是真实服务器行为，而不是伪造的 NDJSON。
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  DESKTOP_VIEWPORT,
  MOBILE_VIEWPORT,
  SCENARIOS,
  domDigest,
  scenarioMatches,
} from './scenarios.mjs'
import { StubClient } from './stub-client.mjs'
import { zipSync } from 'fflate'

const HERE = dirname(fileURLToPath(import.meta.url))
const CENTER_ROOT = dirname(HERE)
const SERVER_BIN = join(CENTER_ROOT, 'bin', 'aurora-center.js')
const DIST_INDEX = join(CENTER_ROOT, 'dist-web', 'index.html')

/** 管理员账号（CLI `init` 建，密码已知；`start` 自动引导时密码是随机打印一次、拿不到） */
const ADMIN_USER = 'admin'
const ADMIN_PASSWORD = 'aurora-verify-1'

/**
 * 子服务器的临时主密钥：官方模型的上游 Key 只有它可用（`secrets.ts`）。
 * 只作用于本轮临时数据目录，与线上 `/opt/aurora-center/.env` 无关。
 */
const VERIFY_CENTER_SECRET = 'cweb-verify-master-secret'

/** 假上游开放的模型目录（`拉取模型` 的期望结果） */
const UPSTREAM_MODELS = ['verify-model-1', 'verify-model-2', 'verify-model-3']

/** 灌进用量的请求条数：15 条一页 → 第 1 页 15 条、第 2 页 5 条 */
const SEED_USAGE_REQUESTS = 20

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// ───────────────────────── 环境开关 ─────────────────────────

const outDir = process.env.AURORA_CWEB_OUT ?? join(tmpdir(), 'aurora-cweb')
const onlySelectors = (process.env.AURORA_CWEB_ONLY ?? '')
  .split(',')
  .map((item) => item.trim())
  .filter((item) => item !== '')
const themeSwitch = (process.env.AURORA_CWEB_THEME ?? '').trim()
const viewportSwitch = (process.env.AURORA_CWEB_VIEWPORT ?? '').trim()
const keep = process.env.AURORA_CWEB_KEEP === '1'

/**
 * 浏览器探测顺序：显式环境变量 → Edge（x86 版是我们这台机器上实际存在的那个）→
 * 另一条 Edge 路径 → Chrome。找不到就 SKIP（退出码 0）—— 这条 harness 不该让
 * 没装浏览器的机器（比如 CI 里的纯 Linux 容器）变成红的。
 */
function findBrowser() {
  const candidates = [
    process.env.AURORA_CWEB_BROWSER,
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ].filter((item) => typeof item === 'string' && item !== '')
  return candidates.find((item) => existsSync(item)) ?? ''
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createNetServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      probe.close(() => resolve(port))
    })
  })
}

// ───────────────────────── 假上游 + 用量种子 ─────────────────────────

/**
 * 官方模型上游的**协议忠实桩**：`/v1/models` 给目录，`/v1/chat/completions` 回带 `usage`
 * 的普通 JSON（网关对非流式响应同样记 usage，见 `model-gateway.ts`）。
 * 「上游」本来就是外部系统，桩在这里是正确的边界 —— 浏览器与 Center 服务器都是真的。
 */
async function startUpstream() {
  const server = createHttpServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: UPSTREAM_MODELS.map((id) => ({ id })) }))
      return
    }
    if (req.url === '/v1/chat/completions') {
      req.resume()
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            id: 'chatcmpl-verify',
            object: 'chat.completion',
            model: UPSTREAM_MODELS[0],
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: 'ok' },
                finish_reason: 'stop',
              },
            ],
            usage: {
              prompt_tokens: 10,
              completion_tokens: 5,
              total_tokens: 15,
              prompt_tokens_details: { cached_tokens: 2 },
            },
          }),
        )
      })
      return
    }
    res.writeHead(404).end()
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  return { server, port: typeof address === 'object' && address !== null ? address.port : 0 }
}

/** 管理员令牌缓存（每轮只登一次；夹具复位会反复用它） */
let adminTokenCache = ''

async function adminToken(baseUrl) {
  if (adminTokenCache !== '') return adminTokenCache
  const login = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: ADMIN_USER, password: ADMIN_PASSWORD }),
  })
  if (!login.ok) throw new Error(`夹具：管理员登录失败 HTTP ${login.status}`)
  adminTokenCache = (await login.json()).token
  return adminTokenCache
}

/**
 * 把 llm 官方能力配成「指向假上游、开放前两个模型」。
 *
 * **幂等**：每个主题开跑前都会调一次 —— 管理端场景会改这份配置（保存成功与否都算），
 * 两档主题必须从同一个服务端状态起跑，否则第一档的表现会污染第二档。
 */
async function configureLlmFixture(baseUrl, upstreamPort) {
  const response = await fetch(`${baseUrl}/api/admin/model-services/llm`, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${await adminToken(baseUrl)}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      enabled: true,
      type: 'openai-compat',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
      apiKey: 'verify-upstream-key',
      defaultModel: UPSTREAM_MODELS[0],
      models: [
        { id: UPSTREAM_MODELS[0], enabled: true },
        { id: UPSTREAM_MODELS[1], enabled: true },
      ],
    }),
  })
  if (!response.ok) {
    throw new Error(`夹具：配置官方模型失败 HTTP ${response.status} ${await response.text()}`)
  }
}

/** 把官方 TTS 能力复位成「未启用、无模型」，保证 TTS 场景两档主题从同一状态起跑 */
async function resetTtsFixture(baseUrl) {
  const response = await fetch(`${baseUrl}/api/admin/model-services/tts`, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${await adminToken(baseUrl)}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      enabled: false,
      type: 'openai-compat',
      baseUrl: '',
      defaultModel: '',
      models: [],
    }),
  })
  if (!response.ok) {
    throw new Error(`夹具：复位官方 TTS 失败 HTTP ${response.status} ${await response.text()}`)
  }
}

/**
 * Center 客户端更新夹具（docs/09 §10）：通过真实管理员上传/发布接口写入一个带更新说明
 * 的当前版本，供官网下载区、更新说明展示与管理端发布台场景使用。幂等：已有当前版本则跳过。
 */
async function seedReleaseFixture(baseUrl) {
  const current = await fetch(`${baseUrl}/api/updates/current`)
  if (current.ok) {
    const body = await current.json()
    if (body.current != null) return
  }
  const version = '9.9.9'
  const installer = Buffer.from('cweb-release-fixture-installer')
  const blockmap = Buffer.from('cweb-release-fixture-blockmap')
  const sha512 = createHash('sha512').update(installer).digest('base64')
  const manifest = [
    `version: ${version}`,
    'files:',
    `  - url: Aurora-Setup-${version}.exe`,
    `    sha512: ${sha512}`,
    `    size: ${installer.byteLength}`,
    '',
  ].join('\n')
  const token = await adminToken(baseUrl)
  for (const [name, body] of [
    ['latest.yml', Buffer.from(manifest, 'utf8')],
    [`Aurora-Setup-${version}.exe`, installer],
    [`Aurora-Setup-${version}.exe.blockmap`, blockmap],
  ]) {
    const upload = await fetch(
      `${baseUrl}/api/admin/releases/upload?name=${encodeURIComponent(name)}`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream' },
        body,
      },
    )
    if (!upload.ok) throw new Error(`夹具：上传更新资产 ${name} 失败 HTTP ${upload.status}`)
  }
  const publish = await fetch(`${baseUrl}/api/admin/releases/publish`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      releaseNotes: `## v${version} 更新说明\n\n- 说明来自 Aurora Center 发布记录。\n- 下载与安装仍由用户确认。`,
    }),
  })
  if (!publish.ok) throw new Error(`夹具：发布客户端更新失败 HTTP ${publish.status}`)
}

/** 用桩机的 client token 真调网关 N 次，生成真实用量明细（不伪造 NDJSON） */
async function seedUsageRecords({ baseUrl, clientToken }) {
  for (let index = 0; index < SEED_USAGE_REQUESTS; index += 1) {
    const response = await fetch(`${baseUrl}/api/model-gateway/llm/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${clientToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: UPSTREAM_MODELS[0],
        messages: [{ role: 'user', content: `verify seed ${index}` }],
        stream: false,
      }),
    })
    if (!response.ok) {
      throw new Error(`夹具：第 ${index + 1} 次网关调用失败 HTTP ${response.status}`)
    }
    await response.arrayBuffer()
  }
}

/**
 * 插件市场夹具（docs/14 §4）：把仓库里的示例插件真的打包 → 管理员上传 → 发布。
 *
 * 幂等：两档主题共用同一个服务器子进程，第二档发现已发布就跳过。
 */
async function seedPluginFixture(baseUrl) {
  const existing = await fetch(`${baseUrl}/api/plugins`)
  if (existing.ok) {
    const body = await existing.json()
    if ((body.entries ?? []).some((entry) => entry.id === 'com.example.hello')) return
  }
  const dir = join(CENTER_ROOT, '..', '..', 'examples', 'plugins', 'hello-aurora')
  if (!existsSync(join(dir, 'manifest.json'))) return
  const files = {}
  const walk = async (current) => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue
      const absolute = join(current, entry.name)
      if (entry.isDirectory()) await walk(absolute)
      else if (entry.isFile()) {
        const name = absolute
          .slice(dir.length + 1)
          .split('\\')
          .join('/')
        files[name] = new Uint8Array(await readFile(absolute))
      }
    }
  }
  await walk(dir)
  const archive = Buffer.from(zipSync(files, { level: 6 }))
  const token = await adminToken(baseUrl)
  const upload = await fetch(`${baseUrl}/api/admin/plugins/upload`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/octet-stream',
    },
    body: archive,
  })
  if (!upload.ok) {
    throw new Error(`夹具：上传示例插件失败 HTTP ${upload.status} ${await upload.text()}`)
  }
  const staged = await upload.json()
  const publish = await fetch(`${baseUrl}/api/admin/plugins/publish`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: staged.token, changelog: '验收夹具版本' }),
  })
  if (!publish.ok) {
    throw new Error(`夹具：发布示例插件失败 HTTP ${publish.status} ${await publish.text()}`)
  }
}

// ───────────────────────── 服务器子进程 ─────────────────────────

/**
 * 起一个真实的 Center 服务器。
 *
 * 账号走 CLI `init --admin-password`：`/api/auth/register` 只建 `role: 'user'` 的账号
 * （server.ts 的 register 路由 + auth.registerUser 固定 role），而管理端场景需要**管理员**；
 * `start` 的自动引导会把随机密码只打印一次、抓不到。init 与 start 是同一个数据目录，
 * start 时 `ensureAdmin` 发现已有管理员就不再建。
 * 顺手再用 `/api/auth/register` 建一个普通账号：既验证自助注册这条路，也让管理端的
 * 用户表有第二行可看。
 */
async function startServer({ dataDir, port }) {
  const logs = { out: '', err: '' }
  // 官方模型的上游 Key 需要主密钥才能落盘（secrets.ts）；给子进程一个本轮专用的值，
  // 不读也不写开发机环境里可能存在的 AURORA_CENTER_SECRET。
  const env = { ...process.env, AURORA_CENTER_SECRET: VERIFY_CENTER_SECRET }
  const runOnce = (args, label) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [SERVER_BIN, ...args], {
        cwd: CENTER_ROOT,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      child.stdout.on('data', (chunk) => {
        logs.out += String(chunk)
      })
      child.stderr.on('data', (chunk) => {
        logs.err += String(chunk)
      })
      child.once('error', reject)
      child.once('exit', (code) => {
        if (code === 0) resolve()
        else reject(new Error(`${label} 退出码 ${code}\n${logs.out}\n${logs.err}`))
      })
    })

  await runOnce(
    ['init', '--data', dataDir, '--admin-user', ADMIN_USER, '--admin-password', ADMIN_PASSWORD],
    'aurora-center init',
  )

  logs.out = ''
  logs.err = ''
  const server = spawn(
    process.execPath,
    [SERVER_BIN, 'start', '--host', '127.0.0.1', '--port', String(port), '--data', dataDir],
    {
      cwd: CENTER_ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  let exited = null
  server.stdout.on('data', (chunk) => {
    logs.out += String(chunk)
  })
  server.stderr.on('data', (chunk) => {
    logs.err += String(chunk)
  })
  server.once('exit', (code, signal) => {
    exited = { code, signal }
  })

  const baseUrl = `http://127.0.0.1:${port}`
  const deadline = Date.now() + 15_000
  for (;;) {
    if (exited !== null) {
      throw new Error(
        `Center 服务器提前退出（code=${exited.code} signal=${exited.signal}）\n${logs.out}\n${logs.err}`,
      )
    }
    try {
      const response = await fetch(`${baseUrl}/`)
      if (response.ok) break
    } catch {
      // 还没起来：继续等
    }
    if (Date.now() > deadline) {
      throw new Error(`Center 服务器 15s 内未就绪\n${logs.out}\n${logs.err}`)
    }
    await sleep(200)
  }
  return { server, baseUrl, logs }
}

/** 结束服务器：先请它自己收尾（CLI 挂了 SIGTERM），超时再硬杀 */
async function stopServer(server) {
  if (server.exitCode !== null || server.signalCode !== null) return
  const done = new Promise((resolve) => server.once('exit', resolve))
  server.kill('SIGTERM')
  const timeout = new Promise((resolve) => setTimeout(resolve, 3000))
  await Promise.race([done, timeout])
  if (server.exitCode === null && server.signalCode === null) server.kill('SIGKILL')
}

// ───────────────────────── 报告 ─────────────────────────

/**
 * 打印 + 落盘一条结果。行格式与桌面端 capture.ts 一致，方便 grep：
 *   `PASS — <场景名> — <判定 JSON>`（失败时打 FAIL 与实际读数）。
 */
function reportLine(check) {
  const flag = check.ok && check.result?.pass !== false ? 'PASS' : 'FAIL'
  const payload = JSON.stringify(check.result ?? null)
  return `${flag} — ${check.name} — ${payload.length > 600 ? `${payload.slice(0, 600)}…` : payload}`
}

async function readPreviousReport(dir) {
  try {
    const raw = await readFile(join(dir, 'report.json'), 'utf8')
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed.checks) ? parsed.checks : []
  } catch {
    return []
  }
}

// ───────────────────────── 浏览器侧 ─────────────────────────

/** 走真实的登录表单（`data-field` 三件套 + 提交按钮），成功后等服务端把控制台渲染出来 */
async function loginThroughForm(page, username, password) {
  await page.waitForSelector('[data-panel="login"]', { timeout: 10_000 })
  await page.type('[data-field="login.username"]', username)
  await page.type('[data-field="login.password"]', password)
  await page.click('[data-action="login.submit"]')
  await page.waitForSelector('[data-panel="console"]', { timeout: 15_000 })
}

async function logout(page) {
  await page.evaluate(() => window.localStorage.clear()).catch(() => undefined)
}

/**
 * 回到"未登录、停在登录页"的干净状态。
 *
 * ⚠️ 必须先有过一次真实导航：新开的标签页停在 `about:blank`，那里**读 localStorage 会抛
 * SecurityError**（踩过一次，整轮以"Access is denied"中断，一条场景都没跑）。
 * 之后用 `reload` 而不是 `goto` —— 同一 URL（含 hash）的 goto 会被当成同文档导航，不重新加载。
 */
async function resetAuth(page, baseUrl) {
  await page.evaluate(() => window.localStorage.clear()).catch(() => undefined)
  // 在 hash 之前加唯一 query，强制真实文档导航；只改 hash 会被应用守卫在 reload 前
  // 改回 console，随后 reload 落到官网而不是登录页。
  await page.goto(`${baseUrl}/?verify=${Date.now()}#/login`, { waitUntil: 'domcontentloaded' })
}

// ───────────────────────── 主流程 ─────────────────────────

async function main() {
  if (!existsSync(DIST_INDEX)) {
    console.error('请先跑 pnpm --filter @aurora/center build')
    process.exit(1)
  }
  const browserPath = findBrowser()
  if (browserPath === '') {
    console.log('SKIP: 未找到可用的浏览器（Edge/Chrome）')
    process.exit(0)
  }

  await mkdir(outDir, { recursive: true })
  const previous = onlySelectors.includes('failed') ? await readPreviousReport(outDir) : []
  const failedNames = previous
    .filter((check) => check.ok === false || check.result?.pass === false)
    .map((check) => check.name)
  const effectiveOnly = onlySelectors.includes('failed') ? failedNames : onlySelectors
  if (onlySelectors.includes('failed') && failedNames.length === 0) {
    console.log('上次报告没有失败项，按 --only failed 语义不跑任何场景')
  }

  const dataDir = await mkdtemp(join(tmpdir(), 'aurora-cweb-'))
  const port = await freePort()
  const startedAt = new Date().toISOString()
  const checks = []
  const files = []
  let server = null
  let browser = null
  let stub = null
  let upstream = null
  let fatal = null

  try {
    const started = await startServer({ dataDir, port })
    server = started.server
    const baseUrl = started.baseUrl
    console.log(`Center 服务器：${baseUrl}（数据目录 ${dataDir}）`)

    // 自助注册一个普通账号（注册路由默认开启；失败不致命 —— 管理端场景只要求 ≥1 行用户）
    const registered = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'verify-user', password: 'verify-user-1' }),
    }).catch(() => null)
    console.log(
      `注册普通账号 verify-user：${registered === null ? '请求失败' : `HTTP ${registered.status}`}`,
    )

    stub = new StubClient({
      baseUrl,
      username: ADMIN_USER,
      password: ADMIN_PASSWORD,
      clientId: 'cweb-stub-1',
    })
    await stub.start()
    await stub.waitWelcome()

    // 整轮开跑前灌夹具：假上游 + 官方模型配置 + 20 次真实网关调用（见文件头「夹具说明」）。
    // 用桩机**自己的** client token，不重新 /api/client/login（那会顶掉桩机的会话）。
    upstream = await startUpstream()
    await configureLlmFixture(baseUrl, upstream.port)
    await resetTtsFixture(baseUrl)
    await seedUsageRecords({ baseUrl, clientToken: stub.token })
    await seedPluginFixture(baseUrl)
    await seedReleaseFixture(baseUrl)
    console.log(
      `夹具已就绪：假上游 127.0.0.1:${upstream.port}，灌入 ${SEED_USAGE_REQUESTS} 条用量明细`,
    )

    const puppeteer = (await import('puppeteer-core')).default
    browser = await puppeteer.launch({
      executablePath: browserPath,
      headless: true,
      args: ['--no-sandbox'],
    })
    // 复制按钮走 navigator.clipboard：localhost 是安全上下文，但权限仍需显式授予
    await browser
      .defaultBrowserContext()
      .overridePermissions(baseUrl, ['clipboard-read', 'clipboard-write'])
      .catch(() => undefined)
    const page = await browser.newPage()
    await page.setViewport(DESKTOP_VIEWPORT)

    const themes = themeSwitch === '' ? ['dark', 'light'] : [themeSwitch]
    for (const theme of themes) {
      // 换主题前把官方模型夹具复位：管理端场景会改这份服务端配置，
      // 不复位的话第一档留下的状态会让第二档从不同的起点起跑（实测被污染过）。
      await configureLlmFixture(baseUrl, upstream.port)
      await resetTtsFixture(baseUrl)
      // CDP 设置 prefers-color-scheme：theme.css 只有 `:root` + light 媒体查询，
      // 不设这一项浏览器默认按 light 走（headless 的缺省是 light）
      await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: theme }])
      const themeSuffix = themes.length > 1 ? `@${theme}` : ''
      // 主题场景自带 `theme-dark` / `theme-light` 这种名字，不再叠后缀（探针名要稳定）
      const displayName = (scenario) =>
        scenario.theme === undefined ? `${scenario.name}${themeSuffix}` : scenario.name
      const selected = SCENARIOS.filter((scenario) => {
        if (scenario.viewport === 'mobile' && viewportSwitch === 'desktop') return false
        if (viewportSwitch === 'mobile' && scenario.viewport !== 'mobile') return false
        if (scenario.theme !== undefined && scenario.theme !== theme) return false
        // 匹配用的是**报告里的名字**（带 `@主题` 后缀）：上一份报告的失败项就长这样，
        // 拿裸场景名去 includes 一个带后缀的选择器会一条都匹配不上（`failed` 会变成空跑）
        return scenarioMatches(displayName(scenario), effectiveOnly)
      })
      if (selected.length === 0) continue

      // 未登录场景先跑（`login-page` 是唯一必须在未登录态的），随后统一登录
      const loggedOutBatch = selected.filter((scenario) => scenario.loggedOut === true)
      const normalBatch = selected.filter((scenario) => scenario.loggedOut !== true)
      if (loggedOutBatch.length > 0 || normalBatch.length > 0) {
        await resetAuth(page, baseUrl)
      }
      for (const scenario of loggedOutBatch) {
        const name = displayName(scenario)
        const file = join(outDir, `${name}.png`)
        let check
        try {
          await page.setViewport(
            scenario.viewport === 'mobile' ? MOBILE_VIEWPORT : DESKTOP_VIEWPORT,
          )
          const ctx = { page, stub, baseUrl, port, theme, outDir }
          const result = await scenario.run(ctx)
          check = { name, file, result, checked: true, ok: true }
        } catch (error) {
          check = {
            name,
            file,
            result: { pass: false, error: String(error) },
            checked: true,
            ok: false,
          }
        }
        if (check.result?.pass === false || check.ok === false) check.dom = await domDigest(page)
        try {
          await page.screenshot({ path: file, fullPage: false })
          files.push(file)
        } catch (error) {
          check.ok = false
          check.result = { ...(check.result ?? {}), screenshotError: String(error) }
        }
        checks.push(check)
        console.log(reportLine(check))
      }
      if (normalBatch.length > 0) {
        await loginThroughForm(page, ADMIN_USER, ADMIN_PASSWORD)
        await page.waitForFunction(
          () => document.querySelector('[data-field="rail.client-row"]') !== null,
          { timeout: 15_000 },
        )
        for (const scenario of normalBatch) {
          const name = displayName(scenario)
          const file = join(outDir, `${name}.png`)
          let check
          try {
            await page.setViewport(
              scenario.viewport === 'mobile' ? MOBILE_VIEWPORT : DESKTOP_VIEWPORT,
            )
            const ctx = { page, stub, baseUrl, port, theme, outDir }
            const result = await scenario.run(ctx)
            check = { name, file, result, checked: true, ok: true }
          } catch (error) {
            check = {
              name,
              file,
              result: { pass: false, error: String(error) },
              checked: true,
              ok: false,
            }
          }
          if (check.result?.pass === false || check.ok === false) {
            check.dom = await domDigest(page)
          }
          try {
            await page.screenshot({ path: file, fullPage: false })
            files.push(file)
          } catch (error) {
            check.ok = false
            check.result = { ...(check.result ?? {}), screenshotError: String(error) }
          }
          checks.push(check)
          console.log(reportLine(check))
        }
      }
    }

    // 每条场景自带前置与收尾，但整轮结束时把界面留在控制台上（截图/肉眼核对方便）
    await logout(page)
    await page.goto(`${baseUrl}/#/login`, { waitUntil: 'domcontentloaded' }).catch(() => undefined)
  } catch (error) {
    fatal = String(error)
  } finally {
    try {
      await browser?.close()
    } catch {
      // 关不掉就算了，进程退出时会被回收
    }
    stub?.close()
    if (upstream !== null) {
      await new Promise((resolve) => upstream.server.close(() => resolve())).catch(() => undefined)
    }
    if (server !== null) {
      if (keep) {
        console.log(`AURORA_CWEB_KEEP=1：保留服务器（port=${port}）与数据目录 ${dataDir}`)
      } else {
        await stopServer(server)
        await rm(dataDir, { recursive: true, force: true }).catch(() => undefined)
      }
    } else if (!keep) {
      await rm(dataDir, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  const failed = checks.filter((check) => check.ok === false || check.result?.pass === false)
  const report = {
    dir: outDir,
    browser: browserPath,
    startedAt,
    finishedAt: new Date().toISOString(),
    port,
    themes: themeSwitch === '' ? ['dark', 'light'] : [themeSwitch],
    checks,
    files,
    ...(fatal === null ? {} : { fatal }),
  }
  await writeFile(join(outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  console.log(`\n报告：${join(outDir, 'report.json')}`)
  console.log(`场景：${checks.length}，失败：${failed.length}`)
  if (fatal !== null) console.error(`整轮中断：${fatal}`)
  process.exit(fatal !== null || failed.length > 0 ? 2 : 0)
}

export async function verifyDesktopRace(trialEntry) {
  const { runRace } = await import('./desktop-race.mjs')
  const port = await freePort()
  const root = await mkdtemp(join(tmpdir(), 'aurora-race-'))
  let server
  try {
    const started = await startServer({ dataDir: join(root, 'center'), port })
    server = started.server
    return await runRace({
      trialEntry,
      root,
      port,
      baseUrl: started.baseUrl,
      browserPath: findBrowser(),
      password: ADMIN_PASSWORD,
      login: (page) => loginThroughForm(page, ADMIN_USER, ADMIN_PASSWORD),
    })
  } finally {
    if (server) await stopServer(server)
    await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  ;(process.argv.includes('--desktop-race') ? verifyDesktopRace() : main()).catch((error) => {
    console.error(`harness 自身异常：${error?.stack ?? String(error)}`)
    process.exit(2)
  })
}
