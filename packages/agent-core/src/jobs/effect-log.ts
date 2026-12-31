/**
 * 副作用追加日志端口（docs/06 §4.1.1，阶段 03 T03.2）。
 *
 * 与 `jobs/<sessionId>.json` 完全分离：job 文件只做展示 / 续跑游标（300ms 防抖整表重写），
 * 副作用日志是**每 job 一个追加日志**，逐条等待持久化确认，绝不和延迟写共用一份文件。
 *
 * 落盘布局：`<dir>/<sessionId>/<jobId>.jsonl`，首行是 `header`（版本 / 会话 / 任务），
 * 之后每条一个 `{ seq, ...record }` 的 JSON 行。`seq` 从 1 起严格递增。
 *
 * 可靠性口径：
 * - **单写者**：同一日志文件同时只允许一个写者句柄（进程内锁）；第二个写者 `openWriter`
 *   直接拒绝（`E_EFFECT_LOG_LOCKED`）。写者内部按 promise 链串行，并发 append 不会抢同一个 seq。
 * - **持久确认**：写者先 `appendFile` 追加整行，再读回确认该行确实在文件末尾；任一步失败都
 *   抛错，调用方必须禁止启动可变更操作或把结果置为待核对。返回的 seq 只代表已确认落盘。
 * - **损坏检测**：日志是完整 JSONL；尾部没有换行 / 解析失败的残行可丢弃（`trailingPartial`），
 *   但中段任何非法行、非法记录、seq 断裂或 header 不匹配都算损坏（`corruption`），
 *   `recoveryAllowed=false` 阻断恢复，绝不把已开始的操作当成未开始。
 * - **幂等**：状态机认为重复的意图 / 结果 / 核对 / 投影不重复写盘（`duplicate: true`）；
 *   状态机拒绝的记录（重复 start 等）抛 `EffectLogRejectedError`，不落盘。
 *
 * 纯 Node：文件系统经 `FileSystemPort` 注入，不 import electron / DOM。
 */
import { dirname, join } from 'node:path'
import { createNoopLogger, type FileSystemPort, type Logger } from '@aurora/shared'
import {
  applyEffectRecord,
  createEffectLedger,
  isEffectLogRecord,
  type EffectLedgerState,
  type EffectLogRecord,
  type EffectRejectReason,
} from './effects.js'

export const EFFECT_LOG_VERSION = 1
export const EFFECT_LOG_FILE_EXT = '.jsonl'

export interface EffectLogRef {
  sessionId: string
  jobId: string
}

export interface EffectLogHeader {
  type: 'header'
  version: number
  sessionId: string
  jobId: string
}

/** 落盘的一行：header 或带 seq 的记录。 */
export type EffectLogLine =
  EffectLogHeader | { type: 'record'; seq: number; record: EffectLogRecord }

export type EffectLogCorruption =
  | { kind: 'header'; line: number; message: string }
  | { kind: 'mid-file'; line: number; message: string }
  | { kind: 'invalid-record'; line: number; message: string }
  | { kind: 'sequence'; line: number; message: string }

export interface EffectLogReadResult {
  /** 文件是否存在（不存在 ≠ 损坏：首次运行 / 旧版无日志 job）。 */
  exists: boolean
  header?: EffectLogHeader
  /** 成功解析且通过状态机的记录（按落盘顺序）。 */
  records: EffectLogRecord[]
  state: EffectLedgerState
  /** 状态机拒绝的记录（理论上前端不会写出，遇到同样按损坏处理）。 */
  rejected: Array<{ line: number; reason: EffectRejectReason }>
  /** 只有末尾可能有不完整行；true = 该残行已被忽略。 */
  trailingPartial: boolean
  /** 中段损坏；存在时 `recoveryAllowed=false`。 */
  corruption?: EffectLogCorruption
  recoveryAllowed: boolean
  lastSeq: number
  lines: number
}

export interface EffectLogAppendResult {
  ok: true
  seq: number
  /** 状态机判定为重复记录：未再次写盘。 */
  duplicate: boolean
  state: EffectLedgerState
}

export class EffectLogRejectedError extends Error {
  constructor(
    readonly reason: EffectRejectReason,
    message: string,
  ) {
    super(message)
    this.name = 'EffectLogRejectedError'
  }
}

export class EffectLogCorruptError extends Error {
  constructor(
    readonly corruption: EffectLogCorruption,
    message: string,
  ) {
    super(message)
    this.name = 'EffectLogCorruptError'
  }
}

export class EffectLogLockedError extends Error {
  constructor(readonly path: string) {
    super('该副作用日志已被另一个写者占用')
    this.name = 'EffectLogLockedError'
  }
}

export interface EffectLogPortOptions {
  /** 日志根目录（主进程注入 `<userData>/jobs/effects`） */
  dir: string
  fs: FileSystemPort
  logger?: Logger
}

export interface EffectLogWriter {
  readonly ref: EffectLogRef
  readonly path: string
  append(record: EffectLogRecord): Promise<EffectLogAppendResult>
  initialize?(): Promise<void>
  read(): Promise<EffectLogReadResult>
  close(): void
}

/** 进程内单写者锁：key = 日志绝对路径（大小写归一，Windows 路径不区分大小写）。 */
const activeWriters = new Set<string>()

function lockKey(path: string): string {
  return path.replace(/\//g, '\\').toLowerCase()
}

export interface EffectLogPort {
  /** 路径口径（测试 / 诊断用）：`<dir>/<sessionId>/<jobId>.jsonl` */
  pathOf(ref: EffectLogRef): string
  /** 只读：任何时刻可并发调用（不会拿到写了一半的记录）。 */
  read(ref: EffectLogRef): Promise<EffectLogReadResult>
  /** 取得某日志的单写者句柄；文件已由其它写者占用时抛 `EffectLogLockedError`。 */
  openWriter(ref: EffectLogRef): EffectLogWriter
  /** 列出某会话下有日志的任务 id。 */
  listJobIds(sessionId: string): Promise<string[]>
  /** 删除某会话的全部副作用日志（删会话时同步清理）；不存在按成功。 */
  removeSession(sessionId: string): Promise<void>
}

export function createFileEffectLog(options: EffectLogPortOptions): EffectLogPort {
  return new FileEffectLog(options)
}

/** 会话 / 任务 id 白名单归一，防止路径穿越。 */
export function normalizeEffectId(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '') return '_'
  const cleaned = trimmed.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80)
  return cleaned === '' ? '_' : cleaned
}

export function effectLogPath(dir: string, ref: EffectLogRef): string {
  return join(
    dir,
    normalizeEffectId(ref.sessionId),
    `${normalizeEffectId(ref.jobId)}${EFFECT_LOG_FILE_EXT}`,
  )
}

class FileEffectLog implements EffectLogPort {
  private readonly dir: string
  private readonly fs: FileSystemPort
  private readonly logger: Logger

  constructor(options: EffectLogPortOptions) {
    this.dir = options.dir
    this.fs = options.fs
    this.logger = options.logger ?? createNoopLogger()
  }

  pathOf(ref: EffectLogRef): string {
    return effectLogPath(this.dir, ref)
  }

  async read(ref: EffectLogRef): Promise<EffectLogReadResult> {
    return this.readPath(this.pathOf(ref), ref)
  }

  openWriter(ref: EffectLogRef): EffectLogWriter {
    const path = this.pathOf(ref)
    const key = lockKey(path)
    if (activeWriters.has(key)) throw new EffectLogLockedError(path)
    activeWriters.add(key)
    return new FileEffectLogWriter(this.fs, this.logger, ref, path, () => {
      activeWriters.delete(key)
    })
  }

  async listJobIds(sessionId: string): Promise<string[]> {
    try {
      const entries = await this.fs.readdir(join(this.dir, normalizeEffectId(sessionId)))
      return entries
        .filter((name) => name.endsWith(EFFECT_LOG_FILE_EXT) && !name.includes('.corrupt-'))
        .map((name) => name.slice(0, -EFFECT_LOG_FILE_EXT.length))
        .sort()
    } catch {
      return []
    }
  }

  async removeSession(sessionId: string): Promise<void> {
    const dir = join(this.dir, normalizeEffectId(sessionId))
    let entries: string[]
    try {
      entries = await this.fs.readdir(dir)
    } catch {
      return
    }
    for (const entry of entries) {
      try {
        await this.fs.remove(join(dir, entry))
      } catch (error) {
        this.logger.warn('删除副作用日志条目失败', { entry, error: messageOf(error) })
      }
    }
    try {
      await this.fs.remove(dir)
    } catch {
      // 目录可能已被清理，或端口不支持删空目录：不影响调用方
    }
  }

  private async readPath(path: string, ref: EffectLogRef): Promise<EffectLogReadResult> {
    let raw: string
    try {
      raw = await this.fs.readFile(path)
    } catch (error) {
      if (await this.isAbsent(path)) {
        return emptyReadResult(false)
      }
      this.logger.warn('读取副作用日志失败，按不可恢复处理', {
        sessionId: ref.sessionId,
        jobId: ref.jobId,
        error: messageOf(error),
      })
      return {
        ...emptyReadResult(false),
        corruption: { kind: 'mid-file', line: 0, message: '读取副作用日志失败' },
        recoveryAllowed: false,
      }
    }
    return parseEffectLog(raw, ref)
  }

  private async isAbsent(path: string): Promise<boolean> {
    try {
      return !(await this.fs.exists(path))
    } catch {
      return false
    }
  }
}

class FileEffectLogWriter implements EffectLogWriter {
  private closed = false
  /** 写链尾：并发 append 串行排队，每个拿到最新的 seq */
  private chain: Promise<unknown> = Promise.resolve()
  private cached: EffectLogReadResult | undefined

  constructor(
    private readonly fs: FileSystemPort,
    private readonly logger: Logger,
    readonly ref: EffectLogRef,
    readonly path: string,
    private readonly release: () => void,
  ) {}

  async read(): Promise<EffectLogReadResult> {
    const raw = await this.readRaw()
    const result = raw === undefined ? emptyReadResult(false) : parseEffectLog(raw, this.ref)
    this.cached = result
    return result
  }

  async initialize(): Promise<void> {
    if (this.closed) throw new Error('副作用日志写者已关闭')
    const existing = await this.read()
    if (existing.exists) {
      if (!existing.recoveryAllowed) throw new Error('副作用日志无法核对')
      return
    }
    await this.fs.mkdirp(dirname(this.path))
    await this.fs.writeFileAtomic(this.path, renderEffectLog(this.ref, undefined, []))
  }

  append(record: EffectLogRecord): Promise<EffectLogAppendResult> {
    if (this.closed) {
      return Promise.reject(new Error('副作用日志写者已关闭'))
    }
    const run = (): Promise<EffectLogAppendResult> => this.appendNow(record)
    const next = this.chain.then(run, run)
    // 链尾只保留完成信号（吞掉错误供后续继续排队；错误照旧由本次返回的 promise 抛给调用方）
    this.chain = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.release()
  }

  private async readRaw(): Promise<string | undefined> {
    try {
      return await this.fs.readFile(this.path)
    } catch {
      return undefined
    }
  }

  private async appendNow(record: EffectLogRecord): Promise<EffectLogAppendResult> {
    // 每次都以磁盘为准（不信任缓存）：写者可能刚接手一个已有日志文件
    const raw = await this.readRaw()
    const current = raw === undefined ? emptyReadResult(false) : parseEffectLog(raw, this.ref)
    this.cached = current
    if (current.corruption !== undefined) {
      throw new EffectLogCorruptError(
        current.corruption,
        `副作用日志损坏（第 ${current.corruption.line} 行：${current.corruption.message}），拒绝继续写入`,
      )
    }
    let baseRaw = raw
    if (current.trailingPartial) {
      // 尾部残行只可能是上次强停留下的半行（未确认的写入）：把它丢弃，并先用原子重写
      // 清掉残行，否则下一条追加会把残行夹进中段、把尾部损坏升级成不可恢复的损坏。
      baseRaw = renderEffectLog(this.ref, current.header, current.records)
      await this.fs.mkdirp(dirname(this.path))
      await this.fs.writeFileAtomic(this.path, baseRaw)
      const repaired = parseEffectLog(baseRaw, this.ref)
      if (repaired.corruption !== undefined || repaired.trailingPartial) {
        throw new Error('副作用日志尾部残行清理后校验失败')
      }
    }
    const applied = applyEffectRecord(current.state, record)
    if (!applied.ok) {
      throw new EffectLogRejectedError(applied.reason, `副作用记录被状态机拒绝：${applied.reason}`)
    }
    if (applied.duplicate) {
      return { ok: true, seq: current.lastSeq, duplicate: true, state: applied.state }
    }

    const seq = current.lastSeq + 1
    const lines: string[] = []
    if (current.header === undefined) {
      lines.push(
        JSON.stringify({
          type: 'header',
          version: EFFECT_LOG_VERSION,
          sessionId: this.ref.sessionId,
          jobId: this.ref.jobId,
        } satisfies EffectLogHeader),
      )
    }
    const line = JSON.stringify({ type: 'record', seq, record } satisfies EffectLogLine)
    lines.push(line)
    const payload =
      baseRaw !== undefined && baseRaw !== '' && !baseRaw.endsWith('\n')
        ? `\n${lines.join('\n')}\n`
        : `${lines.join('\n')}\n`
    try {
      await this.fs.mkdirp(dirname(this.path))
    } catch {
      // 目录创建失败由 append 自身报错（部分测试替身 mkdirp 为空实现）
    }
    await this.appendRaw(payload)
    // 持久确认：读回并核对末尾确实是刚写入的整行
    const confirmed = await this.readRaw()
    if (confirmed === undefined) {
      throw new Error('副作用日志写入后无法读回确认')
    }
    const expectedTail = `${line}\n`
    if (!confirmed.endsWith(expectedTail)) {
      throw new Error('副作用日志写入后读回不一致（可能被截断或并发写入）')
    }
    const verified = parseEffectLog(confirmed, this.ref)
    this.cached = verified
    if (verified.corruption !== undefined || verified.lastSeq !== seq) {
      throw new Error('副作用日志写入后校验失败')
    }
    return { ok: true, seq, duplicate: false, state: applied.state }
  }

  private async appendRaw(payload: string): Promise<void> {
    if (this.fs.appendFile !== undefined) {
      await this.fs.appendFile(this.path, payload)
      return
    }
    // 极少数测试替身没有 appendFile：按读-改-写降级（生产端口始终走真正的 appendFile）
    const previous = (await this.readRaw()) ?? ''
    await this.fs.writeFileAtomic(this.path, `${previous}${payload}`)
  }
}

function emptyReadResult(exists: boolean): EffectLogReadResult {
  return {
    exists,
    records: [],
    state: createEffectLedger(),
    rejected: [],
    trailingPartial: false,
    recoveryAllowed: true,
    lastSeq: 0,
    lines: 0,
  }
}

/** 解析一个副作用日志文件（纯函数；损坏口径见文件头注释）。 */
export function parseEffectLog(raw: string, ref: EffectLogRef): EffectLogReadResult {
  const result = emptyReadResult(true)
  // 空文件（大小 0）只可能是「还没写下第一行」，按合法空账本处理；之后写入时会补 header。
  // 非空文件缺 header 则按损坏处理。
  if (raw === '') {
    return result
  }
  const hasFinalNewline = raw.endsWith('\n')
  const rawLines = raw.split('\n')
  if (hasFinalNewline) rawLines.pop()
  let header: EffectLogHeader | undefined
  let state: EffectLedgerState = createEffectLedger()
  let lastSeq = 0
  const records: EffectLogRecord[] = []

  for (let index = 0; index < rawLines.length; index += 1) {
    const line = rawLines[index] ?? ''
    const lineNumber = index + 1
    const isLast = index === rawLines.length - 1
    if (line.trim() === '') {
      if (!isLast || hasFinalNewline) {
        result.corruption = { kind: 'mid-file', line: lineNumber, message: '空行' }
        break
      }
      // 末尾空行：仍是残行
      result.trailingPartial = true
      break
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      if (isLast && !hasFinalNewline) {
        // 很可能是上次强停写了一半：丢弃残行，但不把它当作「未开始」
        result.trailingPartial = true
        break
      }
      result.corruption = { kind: 'mid-file', line: lineNumber, message: '非法 JSON 行' }
      break
    }
    if (index === 0 && isHeaderLineLike(parsed)) {
      const candidate = parsed as unknown as EffectLogHeader
      if (
        candidate.version !== EFFECT_LOG_VERSION ||
        candidate.sessionId !== ref.sessionId ||
        candidate.jobId !== ref.jobId
      ) {
        result.corruption = { kind: 'header', line: lineNumber, message: 'header 与日志归属不符' }
        break
      }
      header = candidate
      continue
    }
    if (isRecordEnvelopeLike(parsed)) {
      if (header === undefined) {
        result.corruption = { kind: 'header', line: lineNumber, message: '首行必须是 header' }
        break
      }
      const seq = parsed['seq']
      if (typeof seq !== 'number' || !Number.isInteger(seq) || seq !== lastSeq + 1) {
        result.corruption = {
          kind: 'sequence',
          line: lineNumber,
          message: 'seq 不连续（缺失记录不被推断为已成功）',
        }
        break
      }
      const body = parsed['record']
      if (!isEffectLogRecord(body)) {
        result.corruption = {
          kind: 'invalid-record',
          line: lineNumber,
          message: '副作用记录形状非法',
        }
        break
      }
      const applied = applyEffectRecord(state, body)
      if (!applied.ok) {
        result.rejected.push({ line: lineNumber, reason: applied.reason })
        result.corruption = {
          kind: 'invalid-record',
          line: lineNumber,
          message: `状态机拒绝：${applied.reason}`,
        }
        break
      }
      state = applied.state
      records.push(body)
      lastSeq = seq
      continue
    }
    result.corruption = { kind: 'mid-file', line: lineNumber, message: '未知行类型' }
    break
  }

  // 无 corruption 且没有 trailingPartial 才算可恢复；空文件 = 缺 header = 不可恢复
  if (header === undefined && result.corruption === undefined && !result.trailingPartial) {
    result.corruption = { kind: 'header', line: 1, message: '缺少 header' }
  }
  // 只有 header、没有记录：合法空账本
  result.exists = true
  result.header = header
  result.records = records
  result.state = state
  result.lastSeq = lastSeq
  result.lines = rawLines.length
  result.recoveryAllowed = result.corruption === undefined && result.rejected.length === 0
  return result
}

/** 把已确认的记录重新渲染成干净日志（丢弃尾部残行后重写用；不改变 seq 与内容）。 */
function renderEffectLog(
  ref: EffectLogRef,
  header: EffectLogHeader | undefined,
  records: readonly EffectLogRecord[],
): string {
  const lines: string[] = []
  lines.push(
    JSON.stringify(
      header ?? {
        type: 'header',
        version: EFFECT_LOG_VERSION,
        sessionId: ref.sessionId,
        jobId: ref.jobId,
      },
    ),
  )
  records.forEach((record, index) => {
    lines.push(JSON.stringify({ type: 'record', seq: index + 1, record }))
  })
  return `${lines.join('\n')}\n`
}

function isHeaderLineLike(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return (
    record['type'] === 'header' &&
    typeof record['version'] === 'number' &&
    typeof record['sessionId'] === 'string' &&
    typeof record['jobId'] === 'string'
  )
}

function isRecordEnvelopeLike(
  value: unknown,
): value is Record<string, unknown> & { type: 'record'; seq: unknown; record: unknown } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return record['type'] === 'record' && typeof record['seq'] === 'number' && 'record' in record
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
