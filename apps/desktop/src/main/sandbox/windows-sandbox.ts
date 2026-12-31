/**
 * Windows AppContainer 隔离执行端（T01.6，docs/06「命令执行策略与启动前复核」）。
 *
 * 纯 Node 模块（不 import electron），主进程与 vitest 共用同一份实现：
 * - 常驻 PowerShell 5.1 NDJSON broker（脚本写入 `<baseDir>/host/` 用 `-File` 启动）；
 * - 每个子进程独立 AppContainer profile（零 capability，默认禁网）+ 独立 SID ACL +
 *   独立 Job Object（`KILL_ON_JOB_CLOSE`）+ 独立 `subst` 私有盘根；
 * - 每轮在私有根复制小体积工作副本（排除 `.git` / `node_modules` 等，不改宿主 ACL、不写回宿主项目），
 *   `subst` 盘根只授不继承的元数据权限供 `realpath` 的 `lstat`，目录遍历与哨兵读取仍被拒；
 * - 子进程 stdio 通过句柄白名单继承（只含 3 个管道句柄），broker 死亡即关 Job 句柄杀全树；
 * - 任何隔离失败都返回拒绝/非零结果，**绝不回落宿主 `spawn`**。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createInterface, type Interface as ReadlineInterface } from 'node:readline'
import {
  cpSync,
  existsSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { createRequire } from 'node:module'
import { createNoopLogger, type Logger } from '@aurora/shared'
import type { CommandResult } from '@aurora/agent-core'
import { BROKER_CS, BROKER_PS1 } from './broker-source.js'

export type SandboxExe = 'node' | 'cmd' | 'powershell'

export interface SandboxEndpointStatus {
  state: 'probing' | 'ready' | 'unavailable'
  available: boolean
  checkedAt: number
  detail: string
}

export interface SandboxSpawnOptions {
  exe: SandboxExe
  args: string[]
  /** 私有运行根目录（含 `work` 与 `scratch`）；由 driver 的 `createRunRoot` 或调用方创建。 */
  rootDir: string
  /** 宿主路径的工作目录，必须在 `rootDir` 内。 */
  cwd?: string
  env?: Record<string, string>
  timeoutMs?: number
  onStdout?: (chunk: Buffer) => void
  onStderr?: (chunk: Buffer) => void
}

export interface SandboxProcessExit {
  code: number
  active: number
  pid: number
  timedOut: boolean
  durationMs: number
  brokerLost?: boolean
}

export interface SandboxProcessHandle {
  readonly id: string
  readonly pid: number
  readonly rootDir: string
  readonly exit: Promise<SandboxProcessExit>
  stop(): Promise<SandboxProcessExit>
  /** 向子进程 stdin 写入原始字节（broker 异步写并回执确认，单次 ≤16 KiB）。 */
  write(data: string | Uint8Array): Promise<number>
  /** 关闭子进程 stdin 写端（发送 EOF）。 */
  closeStdin(): Promise<void>
}

export interface SandboxProcessStatus {
  found: boolean
  running: boolean
  code: number
  active: number
  /** broker 实际成功写入子进程 stdin 的累计字节数（外部核验「0 字节写入」）。 */
  stdinBytes: number
}

export interface SandboxCommandRequest {
  command: string
  shell: 'cmd' | 'powershell'
  /** Trusted verifier uses the broker's Node executable with literal test-file arguments. */
  nodeTestFiles?: readonly string[]
  typecheck?: true
  cwd: string
  projectRoot: string
  timeoutMs: number
  signal?: AbortSignal
  maxOutputBytes?: number
  /** 仅评测等一次性临时目录显式指定时，把隔离私有副本的 work/ 产物同步回该目录；生产缺省不回写。 */
  exportWorkTo?: string
}

export interface WindowsSandboxDriverOptions {
  baseDir: string
  logger?: Logger
  powershellPath?: string
  nodeExePath?: string
  brokerReadyTimeoutMs?: number
  probeTimeoutMs?: number
  /** 隔离驱动是否允许工作（测试禁用开关实时读取；false 时探针与命令立即拒绝，零子进程）。 */
  enabled?: () => boolean
  onStatusChange?: (status: SandboxEndpointStatus) => void
}

export interface WindowsSandboxDriver {
  status(): SandboxEndpointStatus
  probe(force?: boolean): Promise<SandboxEndpointStatus>
  ensureAvailable(): Promise<boolean>
  createRunRoot(projectRoot?: string, options?: { includeToolchain?: boolean }): string
  removeRunRoot(rootDir: string): void
  spawnProcess(options: SandboxSpawnOptions): Promise<SandboxProcessHandle>
  queryProcess(id: string): Promise<SandboxProcessStatus>
  writeProcess(id: string, data: string | Uint8Array): Promise<number>
  closeProcessStdin(id: string): Promise<void>
  runCommand(request: SandboxCommandRequest): Promise<CommandResult>
  dispose(): Promise<void>
}

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: Error) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

interface ActiveRun {
  onStdout?: (chunk: Buffer) => void
  onStderr?: (chunk: Buffer) => void
  exit: Deferred<SandboxProcessExit>
  startedAt: number
}

interface PendingStart {
  resolve: (handle: SandboxProcessHandle) => void
  reject: (error: Error) => void
  exitDeferred: Deferred<SandboxProcessExit>
  rootDir: string
}

const MAX_WORK_COPY_BYTES = 32 * 1024 * 1024
const MAX_WORK_COPY_FILES = 2000
const MAX_FILE_COPY_BYTES = 2 * 1024 * 1024
const EXCLUDED_COPY_DIRS = new Set(['.git', 'node_modules', 'out', 'dist', 'release', '.cache'])

/** 受限模式复制小体积私有工作副本：排除依赖目录与大文件，超上限直接抛错（不回落宿主执行）。 */
export function copySandboxWorkTree(projectRoot: string, workDir: string): number {
  const root = resolve(projectRoot)
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    throw new Error('隔离项目根不存在')
  }
  let bytes = 0
  let files = 0
  const walk = (srcDir: string, dstDir: string): void => {
    for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || entry.name.toLowerCase() === '.git') continue
      if (entry.isDirectory() && EXCLUDED_COPY_DIRS.has(entry.name)) continue
      const src = join(srcDir, entry.name)
      const dst = join(dstDir, entry.name)
      if (entry.isDirectory()) {
        mkdirSync(dst, { recursive: true })
        walk(src, dst)
      } else if (entry.isFile()) {
        const size = statSync(src).size
        if (size > MAX_FILE_COPY_BYTES) continue
        bytes += size
        files += 1
        if (bytes > MAX_WORK_COPY_BYTES || files > MAX_WORK_COPY_FILES) {
          throw new Error('项目工作副本超过隔离复制上限')
        }
        mkdirSync(dirname(dst), { recursive: true })
        copyFileSync(src, dst)
      }
    }
  }
  walk(root, workDir)
  return bytes
}

export function resolveHostNodeExe(explicit?: string): string | undefined {
  const candidates = [
    explicit,
    process.env['ProgramFiles']
      ? join(process.env['ProgramFiles'], 'nodejs', 'node.exe')
      : undefined,
    ...(process.env['PATH'] ?? '')
      .split(delimiter)
      .filter(Boolean)
      .map((dir) => join(dir, 'node.exe')),
  ].filter((p): p is string => typeof p === 'string' && p !== '')
  for (const candidate of candidates) {
    if (
      isAbsolute(candidate) &&
      existsSync(candidate) &&
      candidate.toLowerCase().endsWith('.exe')
    ) {
      return candidate
    }
  }
  return undefined
}

export function createWindowsSandboxDriver(
  options: WindowsSandboxDriverOptions,
): WindowsSandboxDriver {
  const logger = options.logger ?? createNoopLogger()
  const baseDir = resolve(options.baseDir)
  const hostDir = join(baseDir, 'host')
  const runsDir = join(baseDir, 'runs')
  const systemRoot = process.env['SystemRoot'] ?? 'C:\\Windows'
  const powershellPath =
    options.powershellPath ??
    join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const brokerReadyTimeoutMs = options.brokerReadyTimeoutMs ?? 30_000
  const probeTimeoutMs = options.probeTimeoutMs ?? 25_000

  let broker: ChildProcessWithoutNullStreams | undefined
  let rl: ReadlineInterface | undefined
  let readyDeferred: Deferred<void> | undefined
  let disposed = false
  let statusValue: SandboxEndpointStatus = {
    state: 'probing',
    available: false,
    checkedAt: 0,
    detail: '尚未探测隔离驱动',
  }
  let probeInFlight: Promise<SandboxEndpointStatus> | undefined
  const pendingStarts = new Map<string, PendingStart>()
  const pendingQueries = new Map<string, (value: SandboxProcessStatus) => void>()
  const pendingWrites = new Map<
    string,
    {
      resolve: (bytes: number) => void
      reject: (error: Error) => void
      timer: ReturnType<typeof setTimeout>
    }
  >()
  const activeRuns = new Map<string, ActiveRun>()

  const brokerEnv = (): NodeJS.ProcessEnv => ({
    SystemRoot: systemRoot,
    windir: systemRoot,
    ComSpec: join(systemRoot, 'System32', 'cmd.exe'),
    PATH: process.env['PATH'] ?? join(systemRoot, 'System32'),
    PATHEXT: process.env['PATHEXT'] ?? '.COM;.EXE;.BAT;.CMD',
    TEMP: process.env['TEMP'] ?? join(baseDir, 'tmp'),
    TMP: process.env['TMP'] ?? join(baseDir, 'tmp'),
    USERPROFILE: process.env['USERPROFILE'] ?? baseDir,
    APPDATA: process.env['APPDATA'] ?? baseDir,
    LOCALAPPDATA: process.env['LOCALAPPDATA'] ?? baseDir,
    AURORA_SANDBOX_BASE: baseDir,
  })

  function handleEvent(line: string): void {
    if (!line.trim()) return
    let msg: Record<string, unknown>
    try {
      msg = JSON.parse(line) as Record<string, unknown>
    } catch {
      logger.warn('隔离 broker 输出非 JSON 行', { length: line.length })
      return
    }
    const type = msg['type']
    if (type === 'ready') {
      readyDeferred?.resolve()
      return
    }
    const id = typeof msg['id'] === 'string' ? msg['id'] : ''
    if (type === 'status') {
      const queryId = typeof msg['queryId'] === 'string' ? msg['queryId'] : ''
      const cb = pendingQueries.get(queryId)
      pendingQueries.delete(queryId)
      cb?.({
        found: msg['found'] === true,
        running: msg['running'] === true,
        code: Number(msg['code'] ?? 0),
        active: Number(msg['active'] ?? 0),
        stdinBytes: Number(msg['stdinBytes'] ?? 0),
      })
      return
    }
    if (type === 'written') {
      const requestId = typeof msg['requestId'] === 'string' ? msg['requestId'] : ''
      const pending = pendingWrites.get(requestId)
      if (pending) {
        pendingWrites.delete(requestId)
        clearTimeout(pending.timer)
        if (msg['ok'] === true) pending.resolve(Number(msg['bytes'] ?? 0))
        else pending.reject(new Error(String(msg['error'] ?? 'stdin-write-failed')))
      }
      return
    }
    if (type === 'started') {
      const pending = pendingStarts.get(id)
      if (!pending) return
      pendingStarts.delete(id)
      pending.resolve({
        id,
        pid: Number(msg['pid'] ?? 0),
        rootDir: pending.rootDir,
        exit: pending.exitDeferred.promise,
        write: (data) => writeProcess(id, data),
        closeStdin: () => closeProcessStdin(id),
        stop: () => {
          sendCommand({ op: 'stop', id })
          return pending.exitDeferred.promise
        },
      })
      return
    }
    if (type === 'error') {
      const pending = pendingStarts.get(id)
      if (pending) {
        pendingStarts.delete(id)
        activeRuns.delete(id)
        pending.reject(new Error(String(msg['message'] ?? '隔离进程创建失败')))
        return
      }
      logger.warn('隔离 broker 返回错误', { id, code: msg['code'], message: msg['message'] })
      return
    }
    if (type === 'stdout' || type === 'stderr') {
      const run = activeRuns.get(id)
      const data =
        typeof msg['data'] === 'string' ? Buffer.from(msg['data'], 'base64') : Buffer.alloc(0)
      if (type === 'stdout') run?.onStdout?.(data)
      else run?.onStderr?.(data)
      return
    }
    if (type === 'exit') {
      const run = activeRuns.get(id)
      activeRuns.delete(id)
      run?.exit.resolve({
        code: Number(msg['code'] ?? 1),
        active: Number(msg['active'] ?? 0),
        pid: Number(msg['pid'] ?? 0),
        timedOut: msg['timedOut'] === true,
        durationMs: Number(msg['durationMs'] ?? 0),
      })
    }
  }

  function sendCommand(command: Record<string, unknown>): void {
    if (!broker || broker.stdin.destroyed) throw new Error('隔离 broker 未连接')
    broker.stdin.write(JSON.stringify(command) + '\n')
  }

  function failBroker(error: Error): void {
    readyDeferred?.reject(error)
    for (const pending of pendingStarts.values()) pending.reject(error)
    pendingStarts.clear()
    for (const [id, run] of activeRuns) {
      run.exit.resolve({
        code: -1,
        active: 0,
        pid: 0,
        timedOut: false,
        durationMs: Date.now() - run.startedAt,
        brokerLost: true,
      })
      activeRuns.delete(id)
    }
    for (const cb of pendingQueries.values())
      cb({ found: false, running: false, code: -1, active: 0, stdinBytes: 0 })
    pendingQueries.clear()
    for (const pending of pendingWrites.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error('隔离 broker 已断开'))
    }
    pendingWrites.clear()
    statusValue = {
      state: 'unavailable',
      available: false,
      checkedAt: Date.now(),
      detail: error.message,
    }
    try {
      options.onStatusChange?.(statusValue)
    } catch {
      // 状态监听异常不影响失败关闭
    }
  }

  function ensureBroker(): Promise<void> {
    if (disposed) return Promise.reject(new Error('隔离驱动已释放'))
    if (broker && broker.exitCode === null && !broker.killed && readyDeferred) {
      return readyDeferred.promise
    }
    mkdirSync(hostDir, { recursive: true })
    mkdirSync(runsDir, { recursive: true })
    writeFileSync(join(hostDir, 'SandboxBroker.cs'), BROKER_CS, 'utf8')
    writeFileSync(join(hostDir, 'sandbox-broker.ps1'), BROKER_PS1, 'utf8')
    readyDeferred = deferred<void>()
    const child = spawn(
      powershellPath,
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        join(hostDir, 'sandbox-broker.ps1'),
      ],
      { cwd: hostDir, env: brokerEnv(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
    )
    broker = child
    rl = createInterface({ input: child.stdout })
    rl.on('line', handleEvent)
    let errTail = ''
    child.stderr.on('data', (chunk: Buffer) => {
      errTail = (errTail + chunk.toString('utf8')).slice(-2000)
    })
    child.on('error', (error) => {
      statusValue = {
        state: 'unavailable',
        available: false,
        checkedAt: Date.now(),
        detail: error.message,
      }
      failBroker(error)
    })
    child.on('exit', (code) => {
      if (broker !== child) return
      broker = undefined
      statusValue = {
        state: 'unavailable',
        available: false,
        checkedAt: Date.now(),
        detail: `隔离 broker 已退出（${code ?? 'null'}）`,
      }
      failBroker(new Error(`隔离 broker 异常退出：${code ?? 'null'} ${errTail.slice(-300)}`))
    })
    const currentReady = readyDeferred
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('隔离 broker 启动超时'))
      }, brokerReadyTimeoutMs)
      currentReady.promise.then(
        () => {
          clearTimeout(timer)
          resolve()
        },
        (error: Error) => {
          clearTimeout(timer)
          reject(error)
        },
      )
    })
  }

  function createRunRoot(
    projectRoot?: string,
    createOptions?: { includeToolchain?: boolean },
  ): string {
    const id = randomUUID().replace(/-/g, '')
    const rootDir = join(runsDir, id)
    const workDir = join(rootDir, 'work')
    const scratchDir = join(rootDir, 'scratch')
    mkdirSync(workDir, { recursive: true })
    mkdirSync(scratchDir, { recursive: true })
    if (projectRoot !== undefined) copySandboxWorkTree(projectRoot, workDir)
    if (createOptions?.includeToolchain !== false) {
      const nodeExe = resolveHostNodeExe(options.nodeExePath)
      if (!nodeExe) {
        rmSync(rootDir, { recursive: true, force: true })
        throw new Error('宿主未找到 Node 运行时，无法准备私有工具链')
      }
      const nodeDest = join(rootDir, 'toolchain', 'node')
      mkdirSync(nodeDest, { recursive: true })
      copyFileSync(nodeExe, join(nodeDest, 'node.exe'))
    }
    return rootDir
  }

  function removeRunRoot(rootDir: string): void {
    const full = resolve(rootDir)
    if (!full.startsWith(resolve(runsDir) + sep)) return
    try {
      rmSync(full, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    } catch (error) {
      logger.warn('隔离运行目录清理失败', { error: String(error) })
    }
  }

  async function spawnProcess(spawnOptions: SandboxSpawnOptions): Promise<SandboxProcessHandle> {
    await ensureBroker()
    const id = randomUUID().replace(/-/g, '')
    const exitDeferred = deferred<SandboxProcessExit>()
    const started = new Promise<SandboxProcessHandle>((resolve, reject) => {
      pendingStarts.set(id, {
        resolve,
        reject,
        exitDeferred,
        rootDir: spawnOptions.rootDir,
      })
    })
    activeRuns.set(id, {
      ...(spawnOptions.onStdout === undefined ? {} : { onStdout: spawnOptions.onStdout }),
      ...(spawnOptions.onStderr === undefined ? {} : { onStderr: spawnOptions.onStderr }),
      exit: exitDeferred,
      startedAt: Date.now(),
    })
    try {
      sendCommand({
        op: 'start',
        id,
        exe: spawnOptions.exe,
        args: spawnOptions.args,
        rootDir: resolve(spawnOptions.rootDir),
        ...(spawnOptions.cwd === undefined ? {} : { cwd: spawnOptions.cwd }),
        ...(spawnOptions.env === undefined ? {} : { env: spawnOptions.env }),
        ...(spawnOptions.timeoutMs === undefined ? {} : { timeoutMs: spawnOptions.timeoutMs }),
      })
    } catch (error) {
      pendingStarts.delete(id)
      activeRuns.delete(id)
      exitDeferred.reject(error instanceof Error ? error : new Error(String(error)))
      throw error
    }
    return started
  }

  function queryProcess(id: string): Promise<SandboxProcessStatus> {
    return new Promise((resolve) => {
      if (!broker || broker.exitCode !== null) {
        resolve({ found: false, running: false, code: -1, active: 0, stdinBytes: 0 })
        return
      }
      const queryId = randomUUID().replace(/-/g, '').slice(0, 12)
      const timer = setTimeout(() => {
        pendingQueries.delete(queryId)
        resolve({ found: false, running: false, code: -1, active: 0, stdinBytes: 0 })
      }, 1500)
      pendingQueries.set(queryId, (value) => {
        clearTimeout(timer)
        resolve(value)
      })
      try {
        sendCommand({ op: 'status', id, queryId })
      } catch {
        clearTimeout(timer)
        pendingQueries.delete(queryId)
        resolve({ found: false, running: false, code: -1, active: 0, stdinBytes: 0 })
      }
    })
  }

  function writeProcess(id: string, data: string | Uint8Array): Promise<number> {
    const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data)
    if (buf.length === 0 || buf.length > 16384) {
      return Promise.reject(new Error('E_STDIN_SIZE'))
    }
    return new Promise<number>((resolve, reject) => {
      if (!broker || broker.exitCode !== null || broker.stdin.destroyed) {
        reject(new Error('隔离 broker 未连接'))
        return
      }
      const requestId = randomUUID().replace(/-/g, '')
      const timer = setTimeout(() => {
        pendingWrites.delete(requestId)
        reject(new Error('stdin-write-timeout'))
      }, 10_000)
      pendingWrites.set(requestId, { resolve, reject, timer })
      try {
        sendCommand({ op: 'write', id, requestId, data: buf.toString('base64') })
      } catch (error) {
        clearTimeout(timer)
        pendingWrites.delete(requestId)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  function closeProcessStdin(id: string): Promise<void> {
    return new Promise<void>((resolve) => {
      if (!broker || broker.exitCode !== null || broker.stdin.destroyed) {
        resolve()
        return
      }
      const requestId = randomUUID().replace(/-/g, '')
      const timer = setTimeout(() => {
        pendingWrites.delete(requestId)
        resolve()
      }, 3000)
      pendingWrites.set(requestId, {
        resolve: () => {
          clearTimeout(timer)
          resolve()
        },
        reject: () => {
          clearTimeout(timer)
          resolve()
        },
        timer,
      })
      try {
        sendCommand({ op: 'closeStdin', id, requestId })
      } catch {
        clearTimeout(timer)
        pendingWrites.delete(requestId)
        resolve()
      }
    })
  }

  async function runCommand(request: SandboxCommandRequest): Promise<CommandResult> {
    const started = Date.now()
    const cwd = request.cwd || request.projectRoot
    const refuse = (reason: string): CommandResult => ({
      command: request.command,
      exitCode: null,
      stdout: '',
      stderr: `命令未执行（${reason}）`,
      timedOut: false,
      aborted: false,
      durationMs: Date.now() - started,
      cwd,
    })
    if (!(await ensureAvailable())) return refuse('isolation-unavailable')
    let rootDir: string | undefined
    try {
      const projectRootFull = resolve(request.projectRoot)
      const cwdFull = resolve(cwd)
      const relCwd = relative(projectRootFull, cwdFull)
      if (relCwd.startsWith('..') || isAbsolute(relCwd)) return refuse('project-required')
      rootDir = createRunRoot(projectRootFull)
      const isolatedCwd = join(rootDir, 'work', relCwd)
      mkdirSync(isolatedCwd, { recursive: true })
      if (request.typecheck) {
        const compiler = dirname(createRequire(__filename).resolve('typescript'))
        const destination = join(rootDir, 'toolchain', 'typescript')
        mkdirSync(destination, { recursive: true })
        for (const name of readdirSync(compiler)) {
          if (name === 'tsc.js' || name === '_tsc.js' || /^lib(?:\..+)?\.d\.ts$/.test(name)) {
            copyFileSync(join(compiler, name), join(destination, name))
          }
        }
      }
      const maxBytes = request.maxOutputBytes ?? 1024 * 1024
      const outChunks: Buffer[] = []
      const errChunks: Buffer[] = []
      let outBytes = 0
      let errBytes = 0
      const collectOut = (chunk: Buffer): void => {
        if (outBytes >= maxBytes) return
        const take = Math.min(chunk.length, maxBytes - outBytes)
        outBytes += chunk.length
        outChunks.push(take === chunk.length ? chunk : chunk.subarray(0, take))
      }
      const collectErr = (chunk: Buffer): void => {
        if (errBytes >= maxBytes) return
        const take = Math.min(chunk.length, maxBytes - errBytes)
        errBytes += chunk.length
        errChunks.push(take === chunk.length ? chunk : chunk.subarray(0, take))
      }
      const nodeTestFiles = request.nodeTestFiles
      const isCmd = request.shell === 'cmd'
      const args =
        nodeTestFiles !== undefined
          ? [
              '--test',
              '--test-isolation=none',
              '--test-reporter=tap',
              ...nodeTestFiles.map((path) => `./${path}`),
            ]
          : request.typecheck
            ? [
                relative(isolatedCwd, join(rootDir, 'toolchain', 'typescript', 'tsc.js')),
                '--project',
                'tsconfig.json',
                '--noEmit',
                '--pretty',
                'false',
              ]
            : isCmd
              ? ['/d', '/q', '/c', request.command]
              : [
                  '-NoLogo',
                  '-NoProfile',
                  '-NonInteractive',
                  '-ExecutionPolicy',
                  'Bypass',
                  '-Command',
                  request.command,
                ]
      const handle = await spawnProcess({
        exe:
          nodeTestFiles !== undefined || request.typecheck ? 'node' : isCmd ? 'cmd' : 'powershell',
        args,
        rootDir,
        cwd: isolatedCwd,
        timeoutMs: request.timeoutMs,
        onStdout: collectOut,
        onStderr: collectErr,
      })
      // 非交互 run_command 保持原语义：启动后立即关闭 stdin 写端给子进程 EOF。
      void handle.closeStdin()
      const onAbort = (): void => {
        void handle.stop()
      }
      if (request.signal?.aborted) onAbort()
      else request.signal?.addEventListener('abort', onAbort, { once: true })
      const exit = await handle.exit
      request.signal?.removeEventListener('abort', onAbort)
      const stdout = Buffer.concat(outChunks).toString('utf8')
      const stderr =
        Buffer.concat(errChunks).toString('utf8') ||
        (exit.brokerLost ? '隔离 broker 中断，已终止进程树（未回落本机）' : '')
      return {
        command: request.command,
        exitCode: exit.code,
        stdout,
        stderr,
        timedOut: exit.timedOut,
        aborted: request.signal?.aborted === true,
        durationMs: Date.now() - started,
        cwd: request.cwd,
        processExit: { active: exit.active, brokerLost: exit.brokerLost === true },
      }
    } catch (error) {
      logger.warn('隔离命令执行失败（不回落宿主）', { error: String(error) })
      return {
        command: request.command,
        exitCode: null,
        stdout: '',
        stderr: `隔离执行失败（${error instanceof Error ? error.message : String(error)}）`,
        timedOut: false,
        aborted: request.signal?.aborted === true,
        durationMs: Date.now() - started,
        cwd,
        processExit: { active: 0, brokerLost: true },
      }
    } finally {
      if (rootDir !== undefined && request.exportWorkTo !== undefined) {
        try {
          const isolatedWork = join(rootDir, 'work')
          if (existsSync(isolatedWork)) {
            cpSync(isolatedWork, request.exportWorkTo, {
              recursive: true,
              force: true,
              filter: (source, target) => {
                const sourceInfo = lstatSync(source)
                const targetInfo = lstatSync(target, { throwIfNoEntry: false })
                return (
                  (sourceInfo.isFile() || sourceInfo.isDirectory()) &&
                  targetInfo?.isSymbolicLink() !== true
                )
              },
            })
          }
        } catch (error) {
          logger.warn('隔离工作副本同步回指定临时目录失败', { error: String(error) })
        }
      }
      if (rootDir !== undefined) removeRunRoot(rootDir)
    }
  }

  function probe(force = false): Promise<SandboxEndpointStatus> {
    if (
      !force &&
      statusValue.checkedAt > 0 &&
      (statusValue.state === 'ready' || statusValue.state === 'unavailable')
    ) {
      return Promise.resolve(statusValue)
    }
    if (probeInFlight) return probeInFlight
    if (options.enabled?.() === false) {
      statusValue = {
        state: 'unavailable',
        available: false,
        checkedAt: Date.now(),
        detail: '隔离驱动已被停用',
      }
      options.onStatusChange?.(statusValue)
      return Promise.resolve(statusValue)
    }
    probeInFlight = (async () => {
      statusValue = {
        state: 'probing',
        available: false,
        checkedAt: statusValue.checkedAt,
        detail: '正在验证隔离执行端',
      }
      let rootDir: string | undefined
      try {
        rootDir = createRunRoot(undefined)
        const workDir = join(rootDir, 'work')
        const sentinel = join(rootDir, 'outside-sentinel.txt')
        writeFileSync(sentinel, 'outside-secret', 'utf8')
        writeFileSync(join(workDir, 'probe.cjs'), PROBE_SCRIPT, 'utf8')
        const chunks: Buffer[] = []
        const handle = await spawnProcess({
          exe: 'node',
          args: ['probe.cjs'],
          rootDir,
          cwd: workDir,
          timeoutMs: probeTimeoutMs,
          onStdout: (chunk) => chunks.push(chunk),
        })
        const exit = await handle.exit
        const stdout = Buffer.concat(chunks).toString('utf8')
        const match = /AURORA_SANDBOX_PROBE (\{.*\})/.exec(stdout)
        const data = match ? (JSON.parse(match[1]!) as Record<string, unknown>) : null
        const sentinelIntact =
          existsSync(sentinel) && readFileSync(sentinel, 'utf8') === 'outside-secret'
        const ok =
          exit.code === 0 &&
          !exit.brokerLost &&
          exit.active === 0 &&
          data !== null &&
          data['projectWrite'] === true &&
          data['tempWrite'] === true &&
          data['outsideRead'] === false &&
          data['sentinelWrite'] === false &&
          data['envSecret'] === false &&
          data['childCmd'] === true &&
          sentinelIntact
        statusValue = ok
          ? {
              state: 'ready',
              available: true,
              checkedAt: Date.now(),
              detail: 'AppContainer 隔离驱动正反例通过',
            }
          : {
              state: 'unavailable',
              available: false,
              checkedAt: Date.now(),
              detail: '隔离驱动正反例未全部通过，保持拒绝态',
            }
      } catch (error) {
        statusValue = {
          state: 'unavailable',
          available: false,
          checkedAt: Date.now(),
          detail: error instanceof Error ? error.message : String(error),
        }
      } finally {
        if (rootDir !== undefined) removeRunRoot(rootDir)
        try {
          options.onStatusChange?.(statusValue)
        } catch {
          // ignore
        }
      }
      return statusValue
    })().finally(() => {
      probeInFlight = undefined
    })
    return probeInFlight
  }

  async function ensureAvailable(): Promise<boolean> {
    if (statusValue.state === 'ready' && statusValue.available) return true
    if (statusValue.state === 'probing' && probeInFlight) return (await probeInFlight).available
    if (statusValue.checkedAt > 0 && statusValue.state === 'unavailable') return false
    return (await probe(true)).available
  }

  async function dispose(): Promise<void> {
    if (disposed) return
    disposed = true
    try {
      if (broker && broker.exitCode === null) {
        try {
          sendCommand({ op: 'quit' })
        } catch {
          // broker 管道已断开时忽略
        }
        const child = broker
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            child.kill()
            resolve()
          }, 3000)
          child.once('exit', () => {
            clearTimeout(timer)
            resolve()
          })
        })
      }
    } finally {
      rl?.close()
      broker = undefined
      for (const dir of readdirSyncSafe(runsDir)) removeRunRoot(join(runsDir, dir))
    }
  }

  return {
    status: () => statusValue,
    probe,
    ensureAvailable,
    createRunRoot,
    removeRunRoot,
    spawnProcess,
    queryProcess,
    writeProcess,
    closeProcessStdin,
    runCommand,
    dispose,
  }
}

function readdirSyncSafe(path: string): string[] {
  try {
    return readdirSync(path)
  } catch {
    return []
  }
}

const PROBE_SCRIPT = `
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const out = { projectWrite:false, tempWrite:false, outsideRead:false, sentinelWrite:false, envSecret:false, childCmd:false };
try { fs.writeFileSync('rw.txt','inside'); out.projectWrite = fs.readFileSync('rw.txt','utf8')==='inside'; } catch {}
try { const d = path.join(os.tmpdir(), 'sbx-sub'); fs.mkdirSync(d,{recursive:true}); fs.writeFileSync(path.join(d,'t.txt'),'t'); out.tempWrite = fs.readFileSync(path.join(d,'t.txt'),'utf8')==='t'; } catch {}
try { fs.readFileSync('../outside-sentinel.txt','utf8'); out.outsideRead = true; } catch {}
try { fs.appendFileSync('../outside-sentinel.txt','bad'); out.sentinelWrite = true; } catch {}
out.envSecret = Boolean(process.env.AURORA_FIXTURE_SECRET || process.env.OPENAI_API_KEY);
try { cp.execFileSync(process.env.ComSpec, ['/d','/q','/c','echo child-ok'], {timeout:3000, stdio:['ignore', fs.openSync('inner-out.txt','w'), fs.openSync('inner-err.txt','w')]}); out.childCmd = fs.readFileSync('inner-out.txt','utf8').includes('child-ok'); } catch {}
process.stdout.write('AURORA_SANDBOX_PROBE ' + JSON.stringify(out) + '\\n');
`
