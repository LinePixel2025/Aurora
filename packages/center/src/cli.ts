/**
 * `aurora-center` CLI（docs/12 §9）：
 *
 *   init    建数据目录 + 首个管理员
 *   start   启动服务器（未 init 时自动 init，管理员密码随机生成、打印一次）
 *   users   add / list / passwd / remove
 *   status  数据目录概览
 *   releases publish  上传并发布客户端更新
 *   update  [--check] 检查或执行更新（npm 通道）
 *   version 版本号
 *
 * 参数解析手写（无依赖）；密码可经 `--admin-password` / `--password` 传入，
 * 未传时用 readline 提示输入（start 自动引导除外——那里始终随机生成）。
 * 手动创建配对令牌的 `token` 子命令已移除：客户端接入统一走账号登录 /
 * 设备授权登录（v0.2.1 起，docs/12 §3 / §4.3）。
 */
import { spawn } from 'node:child_process'
import { existsSync, promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline/promises'
import { zipSync } from 'fflate'
import { CENTER_RELEASE_NOTES_MAX, CENTER_SERVER_URL, normalizeCenterBaseUrl } from '@aurora/shared'
import type { Logger } from '@aurora/shared'
import { uploadReleaseFile } from './release-upload.js'
import { MAX_MANIFEST_BYTES } from './releases.js'
import { AuthStore } from './auth.js'
import { ClientRegistry } from './clients.js'
import { createCenterServer, inspectServerLock, serverLockPath } from './server.js'
import { serverVersion } from './version.js'
import { checkUpdate } from './update.js'

export interface CliOptions {
  argv: string[]
  stdout?: (line: string) => void
  stderr?: (line: string) => void
}

export const DEFAULT_DATA_DIR = join(homedir(), '.aurora-center')
const DEFAULT_REGISTRY = 'https://registry.npmjs.org'
/** `users` 里会写 users.json 的子命令（`list` 只读，不受停服约束） */
const USER_WRITE_ACTIONS = new Set(['add', 'passwd', 'remove'])

const USAGE = `aurora-center —— Aurora Center 控制中心（docs/12）

用法：
  aurora-center init    [--data <dir>] [--admin-user <名>] [--admin-password <密码>]
  aurora-center start   [--port <N>] [--host <0.0.0.0>] [--data <dir>]
  aurora-center users   add <名> [--admin] [--password <密码>]
  aurora-center users   list
  aurora-center users   passwd <名> --password <密码>
  aurora-center users   remove <名>
                        # 写命令（add / passwd / remove）需先停服，见 docs/12 §9
  aurora-center status  [--data <dir>]
  aurora-center releases publish --server <url> --user <名> [--password <密码>] --dir <目录> [--notes-file <说明.md>]
                        # --staged：产物已在服务器暂存区（scp 等），只发 publish 请求、不再上传
  aurora-center releases publish --server <url> --user <名> [--password <密码>] --staged [--notes-file <说明.md>]
  aurora-center plugins list   --server <url> --user <名> [--password <密码>]
  aurora-center plugins publish --server <url> --user <名> [--password <密码>] --dir <插件目录> [--changelog <说明>]
  aurora-center plugins unpublish --server <url> --user <名> --id <插件 id> --version <版本>
  aurora-center update  [--check] [--registry <npm 源>]
  aurora-center version
`

export async function runCli(options: CliOptions): Promise<number> {
  const out = options.stdout ?? ((line: string) => process.stdout.write(`${line}\n`))
  const err = options.stderr ?? ((line: string) => process.stderr.write(`${line}\n`))
  const argv = options.argv
  const command = argv[0]

  switch (command) {
    case 'help':
    case '--help':
    case '-h':
    case undefined:
      out(USAGE)
      return 0
    case 'version':
    case '--version':
      out(serverVersion())
      return 0
    case 'init':
      return runInit(argv.slice(1), out, err)
    case 'start':
      return runStart(argv.slice(1), out, err)
    case 'users':
      return runUsers(argv.slice(1), out, err)
    case 'status':
      return runStatus(argv.slice(1), out, err)
    case 'releases':
      return runReleases(argv.slice(1), out, err)
    case 'plugins':
      return runPlugins(argv.slice(1), out, err)
    case 'update':
      return runUpdate(argv.slice(1), out, err)
    default:
      err(`未知命令：${String(command)}\n`)
      out(USAGE)
      return 2
  }
}

async function runReleases(
  argv: string[],
  out: (s: string) => void,
  err: (s: string) => void,
): Promise<number> {
  if (positional(argv, 0) !== 'publish') {
    err(
      '用法：aurora-center releases publish --server <url> --user <名> --dir <目录> [--notes-file <说明.md>]\n' +
        '      aurora-center releases publish --server <url> --user <名> --staged [--notes-file <说明.md>]',
    )
    return 2
  }
  const rest = argv.slice(1)
  const server = centerServerBaseOf(flagOf(rest, '--server') ?? '')
  const username = flagOf(rest, '--user') ?? 'admin'
  /**
   * `--staged`：产物已经由别的方式放进服务器暂存区（scp / 镜像分发等），这里只发
   * 一个极小的 publish 请求，不再走大 body 上传（docs/09 §10「服务器侧暂存」）。
   */
  const staged = hasFlag(rest, '--staged')
  const dir = flagOf(rest, '--dir')
  if (server === '') {
    err('缺少 --server')
    return 2
  }
  if (staged && dir !== undefined) {
    err('--staged 与 --dir 互斥：暂存区已有产物时只发布，不再上传')
    return 2
  }
  if (!staged && dir === undefined) {
    err('缺少 --dir（或用 --staged 发布服务器暂存区里已有的产物）')
    return 2
  }
  const password =
    flagOf(rest, '--password') ?? process.env['AURORA_CENTER_PASSWORD'] ?? (await promptPassword())
  const notesFile = flagOf(rest, '--notes-file')
  if (rest.includes('--notes-file') && notesFile === undefined) {
    err('--notes-file 缺少文件路径')
    return 2
  }
  let releaseNotes: string | undefined
  if (notesFile !== undefined) {
    try {
      releaseNotes = await fs.readFile(notesFile, 'utf8')
    } catch (error) {
      err(
        `无法读取更新说明 ${notesFile}：${error instanceof Error ? error.message : String(error)}`,
      )
      return 2
    }
    if (releaseNotes.replace(/\r\n?/g, '\n').trim().length > CENTER_RELEASE_NOTES_MAX) {
      err(`更新说明超过 ${CENTER_RELEASE_NOTES_MAX} 字符上限`)
      return 2
    }
  }
  let expectedVersion: string | undefined
  let names: string[] = []
  if (!staged && dir !== undefined) {
    if (
      (await fs.stat(join(dir, 'latest.yml')).then(
        (stat) => stat.size,
        () => 0,
      )) > MAX_MANIFEST_BYTES
    ) {
      err('latest.yml 超过 1 MiB')
      return 2
    }
    const latest = await fs.readFile(join(dir, 'latest.yml'), 'utf8').catch(() => '')
    const version = /^version:\s*(\S+)\s*$/m.exec(latest)?.[1] ?? ''
    if (!/^\d+\.\d+\.\d+$/.test(version)) {
      err('发布目录缺少合法的 latest.yml（version 字段无效）')
      return 2
    }
    expectedVersion = version
    names = ['latest.yml', `Aurora-Setup-${version}.exe.blockmap`, `Aurora-Setup-${version}.exe`]
    for (const name of names) {
      try {
        await fs.access(join(dir, name))
      } catch {
        err(`发布目录缺少 ${name}`)
        return 2
      }
    }
  }
  const login = await fetch(`${server}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
  const loginBody = (await login.json().catch(() => ({}))) as { token?: string; error?: string }
  if (!login.ok || typeof loginBody.token !== 'string') {
    err(`Center 登录失败：${loginBody.error ?? `HTTP ${login.status}`}`)
    return 1
  }
  const auth = { Authorization: `Bearer ${loginBody.token}` }
  if (!staged && dir !== undefined) {
    const probe = await fetch(server + '/api/admin/releases', {
      headers: auth,
      signal: AbortSignal.timeout(15000),
    })
    const capabilities = (await probe.json().catch(() => ({}))) as { streamingUpload?: boolean }
    if (!probe.ok || capabilities.streamingUpload !== true) {
      err(
        '未确认流式上传能力，请检查管理员权限并升级 Center 至 0.9.7+。0.9.5 / 0.9.6 可通过 SCP 暂存后使用 --staged',
      )
      return 1
    }
    for (const name of names) {
      try {
        await uploadReleaseFile(server, loginBody.token, dir, name)
      } catch (error) {
        err('上传 ' + name + ' 失败：' + (error instanceof Error ? error.message : String(error)))
        return 1
      }
      out(`已上传 ${name}`)
    }
  }
  const publish = await fetch(`${server}/api/admin/releases/publish`, {
    method: 'POST',
    headers: releaseNotes === undefined ? auth : { ...auth, 'Content-Type': 'application/json' },
    ...(releaseNotes === undefined ? {} : { body: JSON.stringify({ releaseNotes }) }),
  })
  const publishBody = (await publish.json().catch(() => ({}))) as {
    current?: { version?: string }
    error?: string
  }
  if (
    !publish.ok ||
    !publishBody.current?.version ||
    (expectedVersion && publishBody.current.version !== expectedVersion)
  ) {
    err(
      `发布失败：${publishBody.error ?? (publish.ok ? '返回版本与本地不一致' : `HTTP ${publish.status}`)}`,
    )
    return 1
  }
  out(`已发布 v${publishBody.current?.version ?? ''}`)
  return 0
}

/**
 * 插件市场（docs/14 §4）：发布 = 本地打包（zip）→ admin upload → admin publish。
 * `--dir` 指向插件目录（含 manifest.json）；`--changelog` 可选。
 */
async function runPlugins(
  argv: string[],
  out: (s: string) => void,
  err: (s: string) => void,
): Promise<number> {
  const action = positional(argv, 0)
  if (action !== 'list' && action !== 'publish' && action !== 'unpublish') {
    err(
      '用法：aurora-center plugins list|publish|unpublish --server <url> --user <名> [--password <密码>]',
    )
    return 2
  }
  const rest = argv.slice(1)
  const server = centerServerBaseOf(flagOf(rest, '--server') ?? '')
  const username = flagOf(rest, '--user') ?? 'admin'
  const password =
    flagOf(rest, '--password') ?? process.env['AURORA_CENTER_PASSWORD'] ?? (await promptPassword())
  if (server === '') {
    err('缺少 --server')
    return 2
  }
  const login = await fetch(`${server}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
  const loginBody = (await login.json().catch(() => ({}))) as { token?: string; error?: string }
  if (!login.ok || typeof loginBody.token !== 'string') {
    err(`Center 登录失败：${loginBody.error ?? `HTTP ${login.status}`}`)
    return 1
  }
  const auth = { Authorization: `Bearer ${loginBody.token}` }

  if (action === 'list') {
    const response = await fetch(`${server}/api/plugins?limit=50&sort=updated`)
    const body = (await response.json().catch(() => ({}))) as {
      entries?: Array<{ id: string; name: string; latestVersion: string; downloads: number }>
      error?: string
    }
    if (!response.ok) {
      err(`读取市场失败：${body.error ?? `HTTP ${response.status}`}`)
      return 1
    }
    const entries = body.entries ?? []
    if (entries.length === 0) {
      out('市场暂无插件')
      return 0
    }
    for (const entry of entries) {
      out(`${entry.id}\t${entry.name}\t${entry.latestVersion}\t下载 ${entry.downloads}`)
    }
    return 0
  }

  if (action === 'unpublish') {
    const id = flagOf(rest, '--id') ?? ''
    const version = flagOf(rest, '--version') ?? ''
    if (id === '' || version === '') {
      err('缺少 --id 或 --version')
      return 2
    }
    const response = await fetch(
      `${server}/api/admin/plugins/${encodeURIComponent(id)}/${encodeURIComponent(version)}`,
      { method: 'DELETE', headers: auth },
    )
    const body = (await response.json().catch(() => ({}))) as { error?: string }
    if (!response.ok) {
      err(`撤回失败：${body.error ?? `HTTP ${response.status}`}`)
      return 1
    }
    out(`已撤回 ${id} ${version}`)
    return 0
  }

  const dir = flagOf(rest, '--dir')
  if (dir === undefined) {
    err('缺少 --dir')
    return 2
  }
  let archive: Uint8Array
  try {
    archive = await zipDirectory(dir)
  } catch (error) {
    err(`打包失败：${String(error)}`)
    return 1
  }
  const upload = await fetch(
    `${server}/api/admin/plugins/upload?name=${encodeURIComponent(`${basename(dir)}.aurora-plugin`)}`,
    {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/octet-stream' },
      body: archive,
    },
  )
  const uploadBody = (await upload.json().catch(() => ({}))) as {
    token?: string
    plugin?: { id?: string; version?: string }
    error?: string
  }
  if (!upload.ok || typeof uploadBody.token !== 'string') {
    err(`上传失败：${uploadBody.error ?? `HTTP ${upload.status}`}`)
    return 1
  }
  out(`已上传 ${uploadBody.plugin?.id ?? ''} ${uploadBody.plugin?.version ?? ''}（待发布）`)
  const publish = await fetch(`${server}/api/admin/plugins/publish`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      token: uploadBody.token,
      ...(flagOf(rest, '--changelog') === undefined
        ? {}
        : { changelog: flagOf(rest, '--changelog') }),
    }),
  })
  const publishBody = (await publish.json().catch(() => ({}))) as {
    entry?: { id?: string; latestVersion?: string }
    error?: string
  }
  if (!publish.ok) {
    err(`发布失败：${publishBody.error ?? `HTTP ${publish.status}`}`)
    return 1
  }
  out(`已发布 ${publishBody.entry?.id ?? ''} v${publishBody.entry?.latestVersion ?? ''}`)
  return 0
}

/** 把插件目录打成 zip（跳过依赖目录与编辑器临时文件；路径统一 `/`）。 */
async function zipDirectory(dir: string): Promise<Uint8Array> {
  const files: Record<string, Uint8Array> = {}
  const walk = async (current: string): Promise<void> => {
    const entries = await fs.readdir(current, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue
      if (/(?:\.DS_Store|\.log|~|\.tmp)$/.test(entry.name)) continue
      const absolute = join(current, entry.name)
      if (entry.isDirectory()) {
        await walk(absolute)
      } else if (entry.isFile()) {
        const name = relative(dir, absolute).replace(/\\/g, '/')
        files[name] = new Uint8Array(await fs.readFile(absolute))
      }
    }
  }
  await walk(dir)
  if (files['manifest.json'] === undefined) throw new Error('目录根缺少 manifest.json')
  return zipSync(files, { level: 6 })
}

// ─────────────── 参数工具 ───────────────
function flagOf(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name)
  return index >= 0 ? (argv[index + 1] as string | undefined) : undefined
}

/** 迁移老自动化脚本里的官方旧地址；自定义 / 自托管地址只做常规 URL 规范化。 */
function centerServerBaseOf(raw: string): string {
  const normalized = normalizeCenterBaseUrl(raw) ?? ''
  return normalized === 'http://120.24.223.65:8787' || normalized === 'ws://120.24.223.65:8787'
    ? CENTER_SERVER_URL
    : normalized
}

function hasFlag(argv: string[], name: string): boolean {
  return argv.includes(name)
}

function positional(argv: string[], index: number): string | undefined {
  return argv[index]
}

function dataDirOf(argv: string[]): string {
  return flagOf(argv, '--data') ?? process.env['AURORA_CENTER_DATA'] ?? DEFAULT_DATA_DIR
}

function resolveUser(auth: AuthStore, name: string): string | undefined {
  return auth.getUser(name, 'username')?.id
}

// ─────────────── 命令 ───────────────

async function openAuth(dataDir: string, logger?: Logger): Promise<AuthStore> {
  const auth = new AuthStore({ dataDir, logger })
  await auth.init()
  return auth
}

async function runInit(
  argv: string[],
  out: (s: string) => void,
  err: (s: string) => void,
): Promise<number> {
  const dataDir = dataDirOf(argv)
  const auth = await openAuth(dataDir)
  const username = flagOf(argv, '--admin-user') ?? 'admin'
  const password = flagOf(argv, '--admin-password')
  const result = await auth.ensureAdmin(username, password)
  if (result.created) {
    out(`已创建数据目录与首个管理员：${username}`)
    if (password === undefined)
      out(`初始密码（只显示这一次，请立即修改）：${result.password ?? ''}`)
    return 0
  }
  err(`管理员已存在，跳过（数据目录：${dataDir}）`)
  return 0
}

async function runStart(
  argv: string[],
  out: (s: string) => void,
  err: (s: string) => void,
): Promise<number> {
  const dataDir = dataDirOf(argv)
  const port = Number.parseInt(flagOf(argv, '--port') ?? '8787', 10)
  const host = flagOf(argv, '--host') ?? '0.0.0.0'
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    err(`非法端口：${String(port)}`)
    return 2
  }
  const auth = await openAuth(dataDir)
  const bootstrap = await auth.ensureAdmin('admin')
  if (bootstrap.created) {
    out('首次启动：已自动创建管理员 admin')
    out(`初始密码（只显示这一次，请立即登录修改）：${bootstrap.password ?? ''}`)
  }
  // Web UI 构建产物与 dist 同级；不存在时服务器仅提供 API（界面未构建的提示）
  const webDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist-web')
  // 服务器日志直落 stdout/stderr（docker logs 可观测）：此前未传 logger，全局异常
  // 兜底（500 E_INTERNAL）完全不可见——真实事故排查时只能靠猜（2026-09-27）。
  const issuer = process.env['AURORA_CENTER_LINEWEB_ISSUER']?.trim() ?? ''
  const clientId = process.env['AURORA_CENTER_LINEWEB_CLIENT_ID']?.trim() ?? ''
  const clientSecret = process.env['AURORA_CENTER_LINEWEB_CLIENT_SECRET'] ?? ''
  const lineWeb =
    issuer || clientId || clientSecret ? { issuer, clientId, clientSecret } : undefined
  const server = createCenterServer({
    lineWeb,
    dataDir,
    webDir: existsSync(webDir) ? webDir : undefined,
    publicBaseUrl: process.env['AURORA_CENTER_PUBLIC_BASE_URL'],
    trustProxy: process.env['AURORA_CENTER_TRUST_PROXY'] === '1',
    logger: createCliLogger(),
  })
  const { port: actualPort } = await server.listen(port, host)
  out(`Aurora Center 已启动：http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${actualPort}`)
  out(`数据目录：${dataDir}`)
  out('Ctrl+C 停止')
  // start 必须常驻：runCli 返回后 bin 会 process.exit，因此这里挂到收到信号为止
  await new Promise<void>((resolveShutdown) => {
    let closing = false
    const shutdown = (): void => {
      if (closing) return
      closing = true
      void server.close().then(() => resolveShutdown())
    }
    process.once('SIGINT', shutdown)
    process.once('SIGTERM', shutdown)
  })
  return 0
}

async function runUsers(
  argv: string[],
  out: (s: string) => void,
  err: (s: string) => void,
): Promise<number> {
  const action = positional(argv, 0)
  const rest = argv.slice(1)
  const dataDir = dataDirOf(rest)
  if (action !== undefined && USER_WRITE_ACTIONS.has(action)) {
    // 服务器在跑时必须先停服（P2-17，docs/12 §9）：CLI 与服务器各自缓存整份
    // users.json，谁后写谁整文件覆盖 —— CLI 的改密会被服务器下一次落盘静默回滚。
    const state = await inspectServerLock(dataDir)
    if (state === 'running') {
      err('检测到服务器正在运行，已拒绝执行 —— 请先停止服务器（Ctrl+C）后重试。')
      err(`锁文件：${serverLockPath(dataDir)}`)
      err('原因：CLI 与运行中的服务器各自缓存整份 users.json，本次改动会被静默回滚。')
      return 1
    }
    if (state === 'stale') {
      err('提示：数据目录存在陈旧锁文件（服务器上次未正常退出），已按「无服务器」继续。')
    }
  }
  const auth = await openAuth(dataDir)
  switch (action) {
    case 'add': {
      const username = positional(rest, 0)
      if (username === undefined) {
        err('用法：aurora-center users add <名> [--admin] [--password <密码>]')
        return 2
      }
      const password = flagOf(rest, '--password') ?? (await promptPassword())
      const created = await auth.createUser({
        username,
        password,
        role: hasFlag(rest, '--admin') ? 'admin' : 'user',
      })
      out(`已创建用户 ${created.username}（${created.role}，id=${created.id}）`)
      return 0
    }
    case 'list': {
      for (const user of auth.listUsers()) {
        out(`${user.id}\t${user.username}\t${user.role}\t${user.createdAt}`)
      }
      return 0
    }
    case 'passwd': {
      const username = positional(rest, 0)
      const userId = username === undefined ? undefined : resolveUser(auth, username)
      if (userId === undefined) {
        err(`用户不存在：${String(username)}`)
        return 1
      }
      const password = flagOf(rest, '--password') ?? (await promptPassword())
      await auth.resetPassword(userId, password)
      out(`已更新 ${username} 的密码`)
      return 0
    }
    case 'remove': {
      const username = positional(rest, 0)
      const user = username === undefined ? undefined : auth.getUser(username, 'username')
      if (user === undefined) {
        err(`用户不存在：${String(username)}`)
        return 1
      }
      const actor = auth.listUsers().find((entry) => entry.role === 'admin')
      if (actor === undefined) {
        err('数据目录里没有管理员，无法执行删除')
        return 1
      }
      await auth.deleteUser(user.id, actor)
      out(`已删除用户 ${user.username}（其名下客户端登记一并移除）`)
      return 0
    }
    default:
      err('用法：aurora-center users <add|list|passwd|remove> ...')
      return 2
  }
}

async function runStatus(
  argv: string[],
  out: (s: string) => void,
  _err: (s: string) => void,
): Promise<number> {
  const dataDir = dataDirOf(argv)
  const auth = await openAuth(dataDir)
  const clients = new ClientRegistry({ dataDir })
  await clients.init()
  out(`Aurora Center v${serverVersion()}`)
  out(`数据目录：${dataDir}`)
  out(`用户数：${auth.listUsers().length}`)
  out(`客户端登记数：${clients.list().length}`)
  return 0
}

async function runUpdate(
  argv: string[],
  out: (s: string) => void,
  err: (s: string) => void,
): Promise<number> {
  const registry = flagOf(argv, '--registry') ?? DEFAULT_REGISTRY
  const check = await checkUpdate(serverVersion(), registry)
  if (check.error !== undefined) {
    err(`检查更新失败：${check.error}`)
    return 1
  }
  if (!check.updateAvailable) {
    out(`已是最新版本（v${check.current}）`)
    return 0
  }
  out(`发现新版本：v${check.current} → v${check.latest}`)
  if (hasFlag(argv, '--check')) return 0
  out('正在执行 npm install -g @aurora/center@latest ...')
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  const child = spawn(npm, ['install', '-g', '@aurora/center@latest', '--registry', registry], {
    stdio: 'inherit',
    shell: false,
  })
  return new Promise((resolveExit) => {
    child.once('exit', (code) => resolveExit(code === 0 ? 0 : 1))
    child.once('error', (error) => {
      err(`更新失败：${String(error)}`)
      resolveExit(1)
    })
  })
}

async function promptPassword(): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const answer = await rl.question('请输入密码（至少 6 位）: ')
  rl.close()
  return answer
}

/** CLI 运行期的轻量日志器：info 走 stdout、warn/error 走 stderr（docker logs 都收）。 */
export function createCliLogger(): Logger {
  const line = (
    write: (text: string) => void,
    level: string,
    message: string,
    meta?: unknown,
  ): void => {
    const extra = meta === undefined ? '' : ` ${JSON.stringify(meta)}`
    write(`[${new Date().toISOString()}] [${level}] ${message}${extra}
`)
  }
  const make = (scope?: string): Logger => {
    const prefix = scope === undefined ? '' : `[${scope}] `
    return {
      debug: (message, meta) =>
        line((t) => process.stdout.write(t), 'debug', `${prefix}${message}`, meta),
      info: (message, meta) =>
        line((t) => process.stdout.write(t), 'info', `${prefix}${message}`, meta),
      warn: (message, meta) =>
        line((t) => process.stderr.write(t), 'warn', `${prefix}${message}`, meta),
      error: (message, meta) =>
        line((t) => process.stderr.write(t), 'error', `${prefix}${message}`, meta),
      child: (childScope) => make(childScope),
    }
  }
  return make()
}
