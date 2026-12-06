/**
 * 更新说明窗口的展示策略与持久化（docs/07 §2.2.4、docs/09 §5）。
 *
 * 纯逻辑、**不 import electron**，可直接单测。状态独立于 settings：
 * `<userData>/update-notice.json`（不进 Schema、不升 `CONFIG_VERSION`），
 * 只记两个版本号 —— 自动弹窗的「每版本一次」与「忽略此版本」都靠它们判定。
 */
import { join } from 'node:path'
import type { Logger, UpdateState } from '@aurora/shared'
import { readJsonFile, writeJsonAtomic } from './plugins/fs-json.js'

export const UPDATE_NOTICE_FILE = 'update-notice.json'

export interface UpdateNoticeRecord {
  /** 已经自动弹过（或用户稍后 / 关闭过）的版本：同版本不再自动弹 */
  seenVersion?: string
  /** 用户点了「忽略此版本」：同版本不再自动弹；新版本到来自动失效 */
  ignoredVersion?: string
}

export interface UpdateNoticeStoreOptions {
  userData: string
  logger?: Logger
}

export function updateNoticePath(userData: string): string {
  return join(userData, UPDATE_NOTICE_FILE)
}

/** 解析落盘记录：坏值 / 空串一律丢弃，不把未知字段带回来。 */
export function parseUpdateNoticeRecord(raw: unknown): UpdateNoticeRecord {
  if (typeof raw !== 'object' || raw === null) return {}
  const record = raw as Record<string, unknown>
  const parsed: UpdateNoticeRecord = {}
  const seen = record['seenVersion']
  if (typeof seen === 'string' && seen.trim() !== '') parsed.seenVersion = seen.trim()
  const ignored = record['ignoredVersion']
  if (typeof ignored === 'string' && ignored.trim() !== '') parsed.ignoredVersion = ignored.trim()
  return parsed
}

/**
 * 是否应该自动弹说明窗：仅 `available` 状态、有版本号、且该版本既没弹过也没被忽略。
 * 返回需要弹出的版本号（没有则 undefined）。
 */
export function decideAutoShow(
  state: Pick<UpdateState, 'status' | 'availableVersion'>,
  record: UpdateNoticeRecord,
): string | undefined {
  if (state.status !== 'available') return undefined
  const version = (state.availableVersion ?? '').trim()
  if (version === '') return undefined
  if (version === record.seenVersion || version === record.ignoredVersion) return undefined
  return version
}

/**
 * 记录读写（懒加载一次）。
 *
 * 写盘失败只 warn —— 弹窗策略是锦上添花，不能因为磁盘异常影响更新检查主流程。
 */
export class UpdateNoticeStore {
  private readonly file: string
  private readonly logger: Logger | undefined
  private record: UpdateNoticeRecord | undefined
  private loading: Promise<UpdateNoticeRecord> | undefined
  private writing: Promise<void> = Promise.resolve()

  constructor(options: UpdateNoticeStoreOptions) {
    this.file = updateNoticePath(options.userData)
    this.logger = options.logger
  }

  load(): Promise<UpdateNoticeRecord> {
    this.loading ??= readJsonFile<unknown>(this.file, {}).then((raw) => {
      this.record = parseUpdateNoticeRecord(raw)
      return this.record
    })
    return this.loading
  }

  /** 当前快照（未加载时为空记录；调用前请 `await load()`）。 */
  snapshot(): UpdateNoticeRecord {
    return { ...(this.record ?? {}) }
  }

  async shouldAutoShow(
    state: Pick<UpdateState, 'status' | 'availableVersion'>,
  ): Promise<string | undefined> {
    const record = await this.load()
    return decideAutoShow(state, record)
  }

  async markSeen(version: string): Promise<void> {
    await this.load()
    if (version.trim() === '' || this.record?.seenVersion === version) return
    this.record = { ...(this.record ?? {}), seenVersion: version }
    await this.persist()
  }

  /** 窗口回执：`ignore` 为 true 才记 `ignoredVersion`；否则等同「稍后」。 */
  async acknowledge(version: string, ignore: boolean): Promise<void> {
    await this.load()
    const trimmed = version.trim()
    if (trimmed === '') return
    const next: UpdateNoticeRecord = { ...(this.record ?? {}), seenVersion: trimmed }
    if (ignore) next.ignoredVersion = trimmed
    if (
      next.seenVersion === this.record?.seenVersion &&
      next.ignoredVersion === this.record?.ignoredVersion
    ) {
      return
    }
    this.record = next
    await this.persist()
  }

  private persist(): Promise<void> {
    const payload = this.record ?? {}
    this.writing = this.writing.then(
      () =>
        writeJsonAtomic(this.file, payload).catch((error: unknown) => {
          this.logger?.warn('更新说明记录写盘失败', { file: this.file, error: String(error) })
        }),
      () => undefined,
    )
    return this.writing
  }
}
