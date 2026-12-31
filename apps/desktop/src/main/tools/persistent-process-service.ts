import { writeFileSync, statSync } from 'node:fs'
import { connect } from 'node:net'
import { join, resolve, sep } from 'node:path'
import {
  awaitProcessReadiness,
  ProcessByteBuffer,
  isPasswordPromptTail,
  sanitizeProcessText,
  type ReadinessResult,
} from '@aurora/agent-core'
import type {
  SandboxProcessHandle,
  SandboxSpawnOptions,
  WindowsSandboxDriver,
} from '../sandbox/windows-sandbox.js'
import { ProcessHandleTable, type ProcessAuthority, type ProcessScope } from './process-service.js'

export type { ProcessAuthority, ProcessScope } from './process-service.js'

export interface PersistentStartRequest {
  readonly scope: ProcessScope
  /** Node 脚本夹具（与 command 二选一）。 */
  readonly script?: string
  /** 隔离 shell 命令（powershell / cmd，在私有工作副本执行）。 */
  readonly command?: string
  readonly shell?: 'powershell' | 'cmd'
  readonly projectRoot?: string
  readonly args?: readonly string[]
  readonly readyProbe?:
    { readonly port: number } | { readonly file: string } | { readonly stdout: string }
  readonly readyTimeoutMs?: number
  readonly pollIntervalMs?: number
  /** 显式申请 PTY；只有隔离 PTY 矩阵通过才允许（当前环境实测未通过 → E_PTY_UNSUPPORTED）。 */
  readonly pty?: boolean
}

export type PersistentStartResult =
  | {
      readonly outcome: 'ready'
      readonly ready: true
      readonly handle: string
      readonly readyAtMs: number
      readonly probeAttempts: number
    }
  | {
      readonly outcome: 'exited-before-ready' | 'ready-timeout'
      readonly ready: false
      readonly handle?: string
      readonly exitCode: number | null
      readonly finishedAtMs: number
      readonly remainingActive: number
    }
  | {
      /** 未指定独立就绪探针的普通后台进程：只表示已启动运行，绝不宣称服务已就绪。 */
      readonly outcome: 'started'
      readonly ready: false
      readonly handle: string
    }

export type ProcessLifecycleState =
  'starting' | 'running' | 'stopping' | 'stopped' | 'exited' | 'failed' | 'lost'

export type ProcessReadinessState =
  'pending' | 'ready' | 'timeout' | 'exited-before-ready' | 'unprobed'

export interface ProcessSummary {
  readonly handle: string
  readonly sessionId: string
  readonly jobId: string
  readonly commandSummary: string
  readonly state: ProcessLifecycleState
  readonly readiness: ProcessReadinessState
  readonly startedAtMs: number
  readonly finishedAtMs?: number
  readonly exitCode: number | null
  readonly lastOutput: string
  readonly stopReason?: string
}

export type ProcessWriteRefusal = 'approval-denied' | 'cancelled' | 'password-prompt' | 'exited'

export type ProcessWriteResult =
  | { readonly written: true; readonly bytesWritten: number }
  | { readonly written: false; readonly bytesWritten: 0; readonly refused: ProcessWriteRefusal }

export interface PersistentProcessServiceOptions {
  driver: Pick<
    WindowsSandboxDriver,
    'ensureAvailable' | 'createRunRoot' | 'removeRunRoot' | 'spawnProcess' | 'queryProcess'
  >
  readAuthority(scope: ProcessScope): ProcessAuthority | undefined
  authorizeStart?(scope: ProcessScope): Promise<boolean> | boolean
  /** 每次 stdin 写入前的额外策略复核（仍拒绝返回 false）。 */
  authorizeInput?(
    scope: ProcessScope,
    summary: ProcessSummary,
    bytesLength: number,
  ): Promise<boolean> | boolean
  ptySupported?: () => boolean
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  getLimits?: () => { perSession: number; total: number; idleMs: number }
  bufferCapacityBytes?: number
  maxReadBytes?: number
  onStderr?: (chunk: string) => void
  onChange?: (sessionId: string) => void
}

interface ManagedProcess {
  handle: string
  readonly scope: ProcessScope
  readonly pid: number
  readonly child: SandboxProcessHandle
  readonly rootDir: string
  readonly startedAtMs: number
  readonly commandSummary: string
  readonly buffer: ProcessByteBuffer
  tailText: string
  readCursor: number
  state: ProcessLifecycleState
  readiness: ProcessReadinessState
  exited: boolean
  exitCode: number | null
  brokerLost: boolean
  finishedAtMs?: number
  stopReason?: string
  stopOnce?: Promise<void>
  writeChain: Promise<unknown>
  rootCleaned: boolean
  lastAccessMono: number
}

const MAX_INPUT_BYTES = 16 * 1024
const MAX_FINISHED_PER_SESSION = 30

/**
 * 阶段 06 T06.2–T06.5 持久隔离管道进程服务。
 * 只绑定登记时的 `SandboxProcessHandle`（Job Object 句柄），绝不按裸 PID 操作；
 * 所有终止路径共用单飞 `stopOnce`，broker 写入回执与内核存活查询保证不静默丢字节、不误判就绪。
 */
export class PersistentProcessService {
  private readonly table: ProcessHandleTable<ManagedProcess>
  private readonly active = new Map<string, ManagedProcess>()
  private readonly records = new Map<string, ManagedProcess>()
  /** spawn 前原子占位（按会话计数）：达到配额时在创建运行根与 spawn 之前直接拒绝，绝不先拉起再杀。 */
  private readonly reservedStarts = new Map<string, number>()
  private readonly registration = new Map<
    string,
    {
      report(
        source: ManagedProcess,
        state: 'running' | 'waiting-input' | 'stopping' | 'exited' | 'failed' | 'lost',
      ): boolean
    }
  >()
  private disposed = false

  constructor(private readonly options: PersistentProcessServiceOptions) {
    this.table = new ProcessHandleTable<ManagedProcess>({
      readAuthority: (scope) => (this.disposed ? undefined : options.readAuthority(scope)),
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.getLimits === undefined ? {} : { getLimits: options.getLimits }),
    })
  }

  get activeCount(): number {
    return this.active.size
  }

  /** 当前有活动进程的会话 id 集合（供主进程定时刷新策略代次并核对撤权）。 */
  activeSessions(): string[] {
    const ids = new Set<string>()
    for (const m of this.active.values()) ids.add(m.scope.sessionId)
    return [...ids]
  }

  async start(request: PersistentStartRequest): Promise<PersistentStartResult> {
    if (this.disposed) throw new Error('E_PROCESS_UNAVAILABLE')
    const commandText = (request.command ?? '').trim()
    const scriptText = request.script ?? ''
    if (commandText === '' && scriptText.trim() === '') throw new Error('E_PROCESS_SCRIPT_REQUIRED')
    if (request.pty === true && this.options.ptySupported?.() !== true) {
      throw new Error('E_PTY_UNSUPPORTED')
    }
    const allowed =
      this.options.authorizeStart === undefined ||
      (await this.options.authorizeStart(request.scope))
    if (!allowed || !(await this.options.driver.ensureAvailable())) {
      throw new Error('E_PROCESS_UNAVAILABLE')
    }
    const reservation = this.reserveStartSlot(request.scope)
    try {
      return await this.startIsolated(request, reservation.release)
    } finally {
      reservation.release()
    }
  }

  private reserveStartSlot(scope: ProcessScope): { release(): void } {
    if (this.options.readAuthority(scope) === undefined) {
      throw new Error('E_PROCESS_UNAVAILABLE')
    }
    const limits = this.options.getLimits?.() ?? { perSession: 2, total: 6, idleMs: 10 * 60_000 }
    const reservedTotal = [...this.reservedStarts.values()].reduce((a, b) => a + b, 0)
    const sessionActive = [...this.active.values()].filter(
      (m) => m.scope.sessionId === scope.sessionId,
    ).length
    const sessionReserved = this.reservedStarts.get(scope.sessionId) ?? 0
    if (!(
      this.active.size + reservedTotal < limits.total &&
      sessionActive + sessionReserved < limits.perSession
    )) {
      throw new Error('E_PROCESS_LIMIT')
    }
    this.reservedStarts.set(scope.sessionId, sessionReserved + 1)
    let released = false
    return {
      release: () => {
        if (released) return
        released = true
        const remaining = (this.reservedStarts.get(scope.sessionId) ?? 1) - 1
        if (remaining <= 0) this.reservedStarts.delete(scope.sessionId)
        else this.reservedStarts.set(scope.sessionId, remaining)
      },
    }
  }

  private async startIsolated(
    request: PersistentStartRequest,
    releaseSlot?: () => void,
  ): Promise<PersistentStartResult> {
    const commandText = (request.command ?? '').trim()
    const scriptText = request.script ?? ''
    const rootDir = this.options.driver.createRunRoot(request.projectRoot)
    const sleep =
      this.options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))

    const holder: { current?: ManagedProcess } = {}
    const earlyChunks: Buffer[] = []
    const ingest = (chunk: Buffer): void => {
      const target = holder.current
      if (!target) {
        earlyChunks.push(chunk)
        return
      }
      target.buffer.append(chunk)
      target.tailText = (target.tailText + sanitizeProcessText(chunk.toString('utf8'))).slice(-2048)
    }

    let spawnOpts: SandboxSpawnOptions
    let commandSummary: string
    if (commandText !== '') {
      const shell = request.shell === 'cmd' ? 'cmd' : 'powershell'
      commandSummary = sanitizeProcessText(commandText).replace(/\s+/g, ' ').slice(0, 80)
      // 写入私有运行根脚本文件再执行：避免 C 运行时 QuoteArg 对 CMD/PowerShell 内层双引号误转义，
      // 同时不占用子进程 stdin（留给逐次审批的交互输入）。
      if (shell === 'cmd') {
        writeFileSync(
          join(rootDir, 'work', 'run.cmd'),
          '@echo off\r\nchcp 65001>nul\r\n' + commandText + '\r\n',
          'utf8',
        )
      } else {
        writeFileSync(
          join(rootDir, 'work', 'run.ps1'),
          "\uFEFF$ProgressPreference='SilentlyContinue'\r\n" +
            '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8\r\n' +
            '$OutputEncoding=[System.Text.Encoding]::UTF8\r\n' +
            commandText +
            '\r\n',
          'utf8',
        )
      }
      spawnOpts = {
        exe: shell,
        args:
          shell === 'cmd'
            ? ['/d', '/q', '/c', 'run.cmd']
            : ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'run.ps1'],
        rootDir,
        cwd: join(rootDir, 'work'),
        timeoutMs: 0,
        onStdout: ingest,
        onStderr: (c) => {
          ingest(c)
          this.options.onStderr?.(c.toString('utf8'))
        },
      }
    } else {
      writeFileSync(join(rootDir, 'work', 'persistent-service.mjs'), scriptText, 'utf8')
      commandSummary = 'node persistent-service'
      spawnOpts = {
        exe: 'node',
        args: ['persistent-service.mjs', ...(request.args ?? [])],
        rootDir,
        cwd: join(rootDir, 'work'),
        timeoutMs: 0,
        onStdout: ingest,
        onStderr: (c) => {
          ingest(c)
          this.options.onStderr?.(c.toString('utf8'))
        },
      }
    }

    let child: SandboxProcessHandle
    try {
      child = await this.options.driver.spawnProcess(spawnOpts)
    } catch (error) {
      this.options.driver.removeRunRoot(rootDir)
      throw error
    }

    const nowMono = this.options.now ?? (() => performance.now())
    const startedAtMs = Date.now()
    const m: ManagedProcess = {
      handle: '',
      scope: { ...request.scope },
      pid: child.pid,
      child,
      rootDir,
      startedAtMs,
      commandSummary,
      buffer: new ProcessByteBuffer({
        ...(this.options.bufferCapacityBytes === undefined
          ? {}
          : { capacityBytes: this.options.bufferCapacityBytes }),
        ...(this.options.maxReadBytes === undefined
          ? {}
          : { maxReadBytes: this.options.maxReadBytes }),
      }),
      tailText: '',
      readCursor: 0,
      state: 'starting',
      readiness: 'pending',
      exited: false,
      exitCode: null,
      brokerLost: false,
      writeChain: Promise.resolve(),
      rootCleaned: false,
      lastAccessMono: nowMono(),
    }
    holder.current = m
    for (const c of earlyChunks) ingest(c)
    earlyChunks.length = 0

    void child.exit.then((exit) => {
      m.exited = true
      m.exitCode = exit.code
      m.brokerLost = exit.brokerLost === true
      this.finish(m)
      this.cleanupRoot(m)
    })

    let reg: ReturnType<ProcessHandleTable<ManagedProcess>['open']>
    try {
      reg = this.table.open(request.scope, () => m)
    } catch (error) {
      await this.stopManaged(m, 'quota-rejected')
      throw error
    }
    m.handle = reg.handle
    this.active.set(reg.handle, m)
    this.records.set(reg.handle, m)
    this.registration.set(reg.handle, reg)
    releaseSlot?.()
    this.notify(m)

    const readExit = async (): Promise<{ exited: boolean; code: number | null }> => {
      const st = await this.options.driver.queryProcess(child.id)
      if (st.found && !st.running) {
        if (!m.exited) await Promise.race([child.exit, sleep(500)])
        m.exited = true
        if (m.exitCode === null) m.exitCode = st.code
      }
      return { exited: m.exited, code: m.exitCode }
    }

    if (request.readyProbe === undefined) {
      if (m.exited || (await readExit()).exited) {
        this.finish(m)
        this.cleanupRoot(m)
        return {
          outcome: 'exited-before-ready',
          ready: false,
          handle: reg.handle,
          exitCode: m.exitCode,
          finishedAtMs: Date.now() - startedAtMs,
          remainingActive: 0,
        }
      }
      reg.report(m, 'running')
      m.state = 'running'
      m.readiness = 'unprobed'
      this.notify(m)
      return { outcome: 'started', ready: false, handle: reg.handle }
    }

    const probe = request.readyProbe
    const readyFilePath = 'file' in probe ? resolve(join(rootDir, 'work', probe.file)) : undefined
    if (readyFilePath !== undefined && !readyFilePath.startsWith(resolve(rootDir) + sep)) {
      await this.stopManaged(m, 'probe-path-outside')
      this.finish(m)
      throw new Error('E_PROCESS_PROBE_PATH')
    }

    const readiness: ReadinessResult = await awaitProcessReadiness(
      {
        timeoutMs: request.readyTimeoutMs ?? 10_000,
        ...(request.pollIntervalMs === undefined ? {} : { intervalMs: request.pollIntervalMs }),
      },
      {
        now: this.options.now ?? (() => performance.now()),
        sleep,
        probe: async () => {
          if (m.exited) return false
          try {
            this.table.access(request.scope, reg.handle, () => true)
          } catch {
            return false
          }
          if ('port' in probe) return tcpProbe(probe.port, 300)
          if ('stdout' in probe) return m.tailText.includes(probe.stdout)
          try {
            return (
              readyFilePath !== undefined && statSync(readyFilePath).mtimeMs >= startedAtMs - 20
            )
          } catch {
            return false
          }
        },
        exited: readExit,
        stopTree: async () => {
          await this.stopManaged(m, 'ready-timeout')
          const st = await this.options.driver.queryProcess(child.id)
          return st.active
        },
      },
    )

    if (readiness.outcome === 'ready' && !m.exited) {
      // 独立探针通过后再做一次短暂存活确认：刚写就绪标记就立即退出的进程不能被瞬时判 ready。
      await sleep(30)
      const settled = await readExit()
      if (settled.exited) {
        m.readiness = 'exited-before-ready'
        this.finish(m)
        this.cleanupRoot(m)
        return {
          outcome: 'exited-before-ready',
          ready: false,
          handle: reg.handle,
          exitCode: m.exitCode,
          finishedAtMs: readiness.finishedAtMs,
          remainingActive: 0,
        }
      }
      reg.report(m, 'running')
      m.state = 'running'
      m.readiness = 'ready'
      this.notify(m)
      return {
        outcome: 'ready',
        ready: true,
        handle: reg.handle,
        readyAtMs: readiness.finishedAtMs,
        probeAttempts: readiness.probeAttempts,
      }
    }

    if (readiness.outcome === 'ready-timeout') {
      m.readiness = 'timeout'
      await this.stopManaged(m, 'ready-timeout')
      return {
        outcome: 'ready-timeout',
        ready: false,
        handle: reg.handle,
        exitCode: m.exitCode,
        finishedAtMs: readiness.finishedAtMs,
        remainingActive: readiness.remainingActive,
      }
    }

    m.readiness = 'exited-before-ready'
    if (!m.exited) {
      await Promise.race([child.exit, sleep(1500)])
      if (!m.exited) await this.stopManaged(m, 'probe-rejected')
    }
    this.finish(m)
    return {
      outcome: 'exited-before-ready',
      ready: false,
      handle: reg.handle,
      exitCode: m.exitCode,
      finishedAtMs: readiness.finishedAtMs,
      remainingActive: 0,
    }
  }

  listForSession(sessionId: string): ProcessSummary[] {
    const items: ProcessSummary[] = []
    for (const m of this.records.values()) {
      if (m.scope.sessionId === sessionId) items.push(this.toSummary(m))
    }
    return items.sort((a, b) => b.startedAtMs - a.startedAtMs)
  }

  async read(
    scope: ProcessScope,
    handle: string,
    cursor?: number,
    maxBytes?: number,
  ): Promise<
    ReturnType<ProcessByteBuffer['read']> & {
      state: ProcessLifecycleState
      readiness: ProcessReadinessState
      exitCode: number | null
    }
  > {
    const m = this.records.get(handle)
    if (!m || !sameScope(m.scope, scope)) throw new Error('E_PROCESS_UNAVAILABLE')
    if (this.active.has(handle)) {
      try {
        this.table.access(scope, handle, () => true)
      } catch {
        await this.stopManaged(m, 'revoked-or-expired')
        throw new Error('E_PROCESS_UNAVAILABLE')
      }
    }
    const result = m.buffer.read({
      cursor: cursor ?? m.readCursor,
      ...(maxBytes === undefined ? {} : { maxBytes }),
    })
    m.readCursor = result.nextCursor
    return {
      ...result,
      state: m.state,
      readiness: m.readiness,
      exitCode: m.exitCode,
    }
  }

  async writeInput(
    scope: ProcessScope,
    handle: string,
    text: string,
    approval: { confirmed: boolean; signal?: AbortSignal },
  ): Promise<ProcessWriteResult> {
    const bytes = Buffer.byteLength(text, 'utf8')
    if (text.length === 0 || bytes > MAX_INPUT_BYTES) throw new Error('E_STDIN_SIZE')
    if (!(await this.options.driver.ensureAvailable())) {
      throw new Error('E_PROCESS_UNAVAILABLE')
    }
    const m = this.records.get(handle)
    if (!m || !sameScope(m.scope, scope)) throw new Error('E_PROCESS_UNAVAILABLE')
    try {
      this.table.access(scope, handle, () => true)
    } catch {
      await this.stopManaged(m, 'revoked-or-expired')
      throw new Error('E_PROCESS_UNAVAILABLE')
    }
    if (m.exited) return { written: false, bytesWritten: 0, refused: 'exited' }

    // 先检查密码提示：即便后续确认通过，也绝不向密码/令牌提示写入任何字节。
    if (isPasswordPromptTail(m.tailText)) {
      await this.stopManaged(m, 'password-prompt')
      return { written: false, bytesWritten: 0, refused: 'password-prompt' }
    }

    const policyOk =
      this.options.authorizeInput === undefined
        ? true
        : await this.options.authorizeInput(scope, this.toSummary(m), bytes)
    if (approval.signal?.aborted === true) {
      await this.stopManaged(m, 'cancelled')
      return { written: false, bytesWritten: 0, refused: 'cancelled' }
    }
    if (!approval.confirmed || !policyOk) {
      await this.stopManaged(m, 'input-rejected')
      return { written: false, bytesWritten: 0, refused: 'approval-denied' }
    }

    const run = m.writeChain.then(async () => {
      this.table.access(scope, handle, () => true)
      if (approval.signal?.aborted === true || m.exited) return false
      await m.child.write(text)
      m.lastAccessMono = (this.options.now ?? (() => performance.now()))()
      return true
    })
    m.writeChain = run.catch(() => undefined)
    try {
      const ok = await run
      if (!ok) {
        await this.stopManaged(m, m.exited ? 'exited-after-queue' : 'revoked-while-queued')
        return { written: false, bytesWritten: 0, refused: m.exited ? 'exited' : 'approval-denied' }
      }
    } catch (error) {
      if (m.exited) return { written: false, bytesWritten: 0, refused: 'exited' }
      await this.stopManaged(m, 'write-failed')
      throw error
    }
    this.notify(m)
    return { written: true, bytesWritten: bytes }
  }

  async closeStdin(scope: ProcessScope, handle: string): Promise<void> {
    await this.table.access(scope, handle, (m) => m.child.closeStdin())
  }

  /** 外部观测用：核对归属后向 broker 查询该句柄对应进程的内核存活 / 活动子进程 / 累计 stdin 写入字节。 */
  async queryKernel(
    scope: ProcessScope,
    handle: string,
  ): Promise<{
    found: boolean
    running: boolean
    code: number
    active: number
    stdinBytes: number
  } | null> {
    const m = this.records.get(handle)
    if (!m || !sameScope(m.scope, scope)) throw new Error('E_PROCESS_UNAVAILABLE')
    if (!this.active.has(handle)) return null
    return this.options.driver.queryProcess(m.child.id)
  }

  async stop(scope: ProcessScope, handle: string): Promise<void> {
    const m = this.records.get(handle)
    if (!m) {
      this.table.access(scope, handle, () => true)
      return
    }
    if (!sameScope(m.scope, scope)) throw new Error('E_PROCESS_UNAVAILABLE')
    if (!this.active.has(handle)) return
    await this.stopManaged(m, 'user-stop')
  }

  /** 用户界面按会话 + 句柄停止（不依赖工作区代次，项目重绑后仍能停掉归属本会话的旧进程）。 */
  async stopForSession(sessionId: string, handle: string): Promise<boolean> {
    const m = this.records.get(handle)
    if (!m) return false
    if (m.scope.sessionId !== sessionId) throw new Error('E_PROCESS_UNAVAILABLE')
    if (!this.active.has(handle)) return true
    await this.stopManaged(m, 'user-stop')
    return true
  }

  /** 撤权 / 空闲过期 / 驱动失活巡检：失去授权或过期句柄必须实际停掉进程树并释放名额。 */
  async reconcile(): Promise<number> {
    let stopped = 0
    for (const [handle, m] of [...this.active.entries()]) {
      if (m.exited) continue
      let valid = false
      try {
        this.table.access(m.scope, handle, () => true)
        valid = true
      } catch {
        valid = false
      }
      if (!valid || !(await this.options.driver.ensureAvailable())) {
        await this.stopManaged(m, valid ? 'driver-unavailable' : 'revoked-or-expired')
        stopped += 1
      }
    }
    return stopped
  }

  async stopSession(sessionId: string, reason = 'session-cleanup'): Promise<void> {
    const tasks: Promise<void>[] = []
    for (const m of this.active.values()) {
      if (m.scope.sessionId === sessionId) tasks.push(this.stopManaged(m, reason))
    }
    await Promise.all(tasks)
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.reservedStarts.clear()
    await Promise.all([...this.active.values()].map((m) => this.stopManaged(m, 'app-exit')))
    for (const m of this.records.values()) this.cleanupRoot(m)
  }

  /** 终态唯一写入点：首个调用生效，后续并发回报幂等忽略。 */
  private finish(m: ManagedProcess): void {
    if (m.finishedAtMs !== undefined) return
    m.finishedAtMs = Date.now()
    if (m.brokerLost) m.state = 'lost'
    else if (m.stopReason === 'ready-timeout' || m.stopReason === 'write-failed') m.state = 'failed'
    else if (m.stopReason !== undefined) m.state = 'stopped'
    else m.state = m.exitCode === 0 ? 'exited' : 'failed'
    if (m.readiness === 'pending') {
      m.readiness = m.state === 'lost' ? 'unprobed' : 'exited-before-ready'
    }
    const tableState = m.state === 'failed' ? 'failed' : m.state === 'lost' ? 'lost' : 'exited'
    this.registration.get(m.handle)?.report(m, tableState)
    this.registration.delete(m.handle)
    this.active.delete(m.handle)
    this.pruneHistory(m.scope.sessionId)
    this.notify(m)
  }

  private pruneHistory(sessionId: string): void {
    const finished = [...this.records.values()]
      .filter(
        (m) =>
          m.scope.sessionId === sessionId &&
          (m.state === 'stopped' ||
            m.state === 'exited' ||
            m.state === 'failed' ||
            m.state === 'lost'),
      )
      .sort((a, b) => a.startedAtMs - b.startedAtMs)
    while (finished.length > MAX_FINISHED_PER_SESSION) {
      const oldest = finished.shift()
      if (oldest) {
        this.records.delete(oldest.handle)
        this.cleanupRoot(oldest)
      }
    }
  }

  private cleanupRoot(m: ManagedProcess): void {
    if (m.rootCleaned) return
    m.rootCleaned = true
    try {
      this.options.driver.removeRunRoot(m.rootDir)
    } catch {
      // ignore cleanup failure
    }
  }

  private stopManaged(m: ManagedProcess, reason: string): Promise<void> {
    if (m.stopOnce) return m.stopOnce
    m.stopReason ??= reason
    this.registration.get(m.handle)?.report(m, 'stopping')
    m.state = 'stopping'
    this.notify(m)
    m.stopOnce = (async () => {
      const sleep =
        this.options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
      try {
        await Promise.race([m.child.stop(), sleep(5000).then(() => null)])
        await Promise.race([m.child.exit, sleep(1500)])
      } catch {
        // stop 失败也不重发第二次终止信号，依赖 broker Job 句柄关闭回收
      }
      m.exited = true
      this.finish(m)
      this.cleanupRoot(m)
    })()
    return m.stopOnce
  }

  private notify(m: ManagedProcess): void {
    try {
      this.options.onChange?.(m.scope.sessionId)
    } catch {
      // 回调异常不影响进程生命周期
    }
  }

  private toSummary(m: ManagedProcess): ProcessSummary {
    return {
      handle: m.handle,
      sessionId: m.scope.sessionId,
      jobId: m.scope.jobId,
      commandSummary: m.commandSummary,
      state: m.state,
      readiness: m.readiness,
      startedAtMs: m.startedAtMs,
      ...(m.finishedAtMs === undefined ? {} : { finishedAtMs: m.finishedAtMs }),
      exitCode: m.exitCode,
      lastOutput: m.buffer.tailSummary(200) || m.tailText.slice(-200).replace(/\s+/g, ' ').trim(),
      ...(m.stopReason === undefined ? {} : { stopReason: m.stopReason }),
    }
  }
}

function sameScope(a: ProcessScope, b: ProcessScope): boolean {
  return a.sessionId === b.sessionId && a.jobId === b.jobId && a.workspaceId === b.workspaceId
}

function tcpProbe(port: number, timeoutMs: number): Promise<boolean> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return Promise.resolve(false)
  return new Promise((resolvePromise) => {
    const socket = connect({ host: '127.0.0.1', port })
    const timer = setTimeout(() => {
      socket.destroy()
      resolvePromise(false)
    }, timeoutMs)
    socket.once('connect', () => {
      clearTimeout(timer)
      socket.destroy()
      resolvePromise(true)
    })
    socket.once('error', () => {
      clearTimeout(timer)
      socket.destroy()
      resolvePromise(false)
    })
  })
}
