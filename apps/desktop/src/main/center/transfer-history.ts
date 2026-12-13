/**
 * 本机 Center 文件传输账本（docs/12 §5）。
 *
 * 成功上传到 Center、或从 Center 接收后各写一条元数据。账本独立于 config /
 * SessionStore，使用懒加载 + 防抖原子写；渲染层只通过 IPC 读取，不接触文件系统。
 *
 * 本文件不 import Electron，可直接被 vitest 加载。
 */
import { randomBytes } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { dirname } from 'node:path'
import type {
  CenterFileTransferDirection,
  CenterFileTransferRecord,
  CenterFileTransferTransport,
  Logger,
} from '@aurora/shared'

export const CENTER_TRANSFER_HISTORY_VERSION = 1
export const CENTER_TRANSFER_WRITE_DEBOUNCE_MS = 250

export interface CenterFileTransferInput {
  direction: CenterFileTransferDirection
  transport: CenterFileTransferTransport
  name: string
  size: number
  fileId?: string
  path?: string
  note?: string
}

export interface CenterFileTransferStoreOptions {
  /** 账本文件（主进程传 `<userData>/center-file-transfers.json`） */
  file: string
  logger: Logger
  now?: () => Date
  writeDebounceMs?: number
  onChanged?: (record: CenterFileTransferRecord) => void
  /** 账本被清空（渲染层据此重拉快照） */
  onCleared?: () => void
}

interface TransferHistoryFile {
  version: number
  records: CenterFileTransferRecord[]
}

export class CenterFileTransferStore {
  private readonly file: string
  private readonly logger: Logger
  private readonly now: () => Date
  private readonly writeDebounceMs: number
  private readonly onChanged?: (record: CenterFileTransferRecord) => void
  private readonly onCleared?: () => void
  private records: CenterFileTransferRecord[] = []
  private loaded = false
  private loading: Promise<void> | undefined
  private dirty = false
  private timer: NodeJS.Timeout | undefined
  private writing: Promise<void> | undefined

  constructor(options: CenterFileTransferStoreOptions) {
    this.file = options.file
    this.logger = options.logger
    this.now = options.now ?? (() => new Date())
    this.writeDebounceMs = Math.max(0, options.writeDebounceMs ?? CENTER_TRANSFER_WRITE_DEBOUNCE_MS)
    this.onChanged = options.onChanged
    this.onCleared = options.onCleared
  }

  /** 按完成时间倒序返回完整账本。 */
  async list(): Promise<CenterFileTransferRecord[]> {
    await this.ensureLoaded()
    return this.records
      .slice()
      .sort((left, right) => right.completedAt.localeCompare(left.completedAt))
      .map((record) => structuredClone(record))
  }

  async find(id: string): Promise<CenterFileTransferRecord | undefined> {
    await this.ensureLoaded()
    const record = this.records.find((item) => item.id === id)
    return record === undefined ? undefined : structuredClone(record)
  }

  async append(input: CenterFileTransferInput): Promise<CenterFileTransferRecord> {
    await this.ensureLoaded()
    const completedAt = this.now()
    const record: CenterFileTransferRecord = {
      id: `tr-${completedAt.getTime().toString(36)}-${randomBytes(5).toString('hex')}`,
      direction: input.direction,
      transport: input.transport,
      name: input.name,
      size: Math.max(0, input.size),
      completedAt: completedAt.toISOString(),
      ...(input.fileId === undefined || input.fileId === '' ? {} : { fileId: input.fileId }),
      ...(input.path === undefined || input.path === '' ? {} : { path: input.path }),
      ...(input.note === undefined || input.note === '' ? {} : { note: input.note }),
    }
    this.records.push(record)
    this.dirty = true
    this.scheduleWrite()
    try {
      this.onChanged?.(structuredClone(record))
    } catch (error) {
      this.logger.warn('文件传输记录变更通知失败', { error: String(error) })
    }
    return structuredClone(record)
  }

  /**
   * 清空账本（只清元数据，**不删文件本体**）。
   *
   * 立即原子写盘（不走防抖）：清空是用户的显式动作，账本不该在磁盘上多留一会儿。
   * 重复调用是幂等的：第二次返回 0。
   */
  async clear(): Promise<number> {
    await this.ensureLoaded()
    const cleared = this.records.length
    if (cleared === 0) return 0
    this.records = []
    this.dirty = true
    await this.writeNow()
    try {
      this.onCleared?.()
    } catch (error) {
      this.logger.warn('文件传输账本清空通知失败', { error: String(error) })
    }
    return cleared
  }

  /** 退出前立即落盘。 */
  async flush(): Promise<void> {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    if (this.writing !== undefined) await this.writing
    if (this.dirty) await this.writeNow()
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return
    if (this.loading !== undefined) return this.loading
    this.loading = (async () => {
      this.records = await this.readFile()
      this.loaded = true
    })()
    try {
      await this.loading
    } finally {
      this.loading = undefined
    }
  }

  private async readFile(): Promise<CenterFileTransferRecord[]> {
    let raw: string
    try {
      raw = await fs.readFile(this.file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      this.logger.warn('文件传输账本读取失败', { error: String(error) })
      return []
    }

    try {
      const parsed = JSON.parse(raw) as unknown
      const root = asRecord(parsed)
      if (root === undefined || root['version'] !== CENTER_TRANSFER_HISTORY_VERSION) {
        throw new Error('version mismatch')
      }
      const records = root['records']
      if (!Array.isArray(records)) throw new Error('records is not an array')
      const valid = records.filter(isTransferRecord)
      if (valid.length !== records.length) {
        this.logger.warn('文件传输账本含无效记录，已跳过', {
          skipped: records.length - valid.length,
        })
      }
      return valid
    } catch (error) {
      await this.backupCorrupt()
      this.logger.warn('文件传输账本损坏，已备份并重建', { error: String(error) })
      return []
    }
  }

  private async backupCorrupt(): Promise<void> {
    try {
      await fs.rename(this.file, `${this.file}.corrupt-${Date.now()}.json`)
    } catch (error) {
      this.logger.warn('文件传输账本损坏备份失败', { error: String(error) })
    }
  }

  private scheduleWrite(): void {
    if (this.writeDebounceMs === 0) {
      void this.writeNow()
      return
    }
    if (this.timer !== undefined) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.writeNow()
    }, this.writeDebounceMs)
    this.timer.unref?.()
  }

  private writeNow(): Promise<void> {
    const run = async (): Promise<void> => {
      if (!this.dirty) return
      this.dirty = false
      const payload: TransferHistoryFile = {
        version: CENTER_TRANSFER_HISTORY_VERSION,
        records: this.records.map((record) => structuredClone(record)),
      }
      try {
        await fs.mkdir(dirname(this.file), { recursive: true })
        const temp = `${this.file}.tmp`
        await fs.writeFile(temp, JSON.stringify(payload, null, 2), 'utf8')
        await fs.rename(temp, this.file)
      } catch (error) {
        this.dirty = true
        this.logger.warn('文件传输账本写入失败', { error: String(error) })
      }
    }
    const previous = this.writing
    this.writing =
      previous === undefined
        ? run()
        : previous.then(
            () => run(),
            () => run(),
          )
    return this.writing
  }
}

function isTransferRecord(value: unknown): value is CenterFileTransferRecord {
  const record = asRecord(value)
  if (record === undefined) return false
  return (
    typeof record['id'] === 'string' &&
    record['id'] !== '' &&
    (record['direction'] === 'upload' || record['direction'] === 'download') &&
    (record['transport'] === 'relay' || record['transport'] === 'lan') &&
    typeof record['name'] === 'string' &&
    record['name'] !== '' &&
    typeof record['size'] === 'number' &&
    Number.isFinite(record['size']) &&
    record['size'] >= 0 &&
    typeof record['completedAt'] === 'string' &&
    Number.isFinite(Date.parse(record['completedAt'])) &&
    optionalString(record['fileId']) &&
    optionalString(record['path']) &&
    optionalString(record['note'])
  )
}

function optionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string'
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}
