/**
 * 更新偏好（docs/09 §5）：自动更新开关只控制启动后的静默检查。
 *
 * 独立于 settings：`<userData>/update-preferences.json`（不进 Schema、不升
 * `CONFIG_VERSION`，也不向 AI 暴露设置工具）。默认开启，保持旧行为。
 */
import { join } from 'node:path'
import type { Logger } from '@aurora/shared'
import { readJsonFile, writeJsonAtomic } from './plugins/fs-json.js'

export const UPDATE_PREFERENCES_FILE = 'update-preferences.json'

export interface UpdatePreferences {
  /** 启动后自动检查新版本；下载与安装始终由用户确认 */
  autoCheck: boolean
}

export const DEFAULT_UPDATE_PREFERENCES: UpdatePreferences = { autoCheck: true }

export interface UpdatePreferencesStoreOptions {
  userData: string
  logger?: Logger
}

export function updatePreferencesPath(userData: string): string {
  return join(userData, UPDATE_PREFERENCES_FILE)
}

/** 宽容解析：缺失 / 非布尔一律回落默认开启。 */
export function parseUpdatePreferences(raw: unknown): UpdatePreferences {
  if (typeof raw !== 'object' || raw === null) return { ...DEFAULT_UPDATE_PREFERENCES }
  const value = (raw as Record<string, unknown>)['autoCheck']
  return { autoCheck: typeof value === 'boolean' ? value : DEFAULT_UPDATE_PREFERENCES.autoCheck }
}

export class UpdatePreferencesStore {
  private readonly file: string
  private record: UpdatePreferences | undefined
  private loading: Promise<UpdatePreferences> | undefined
  private mutation: Promise<void> = Promise.resolve()

  constructor(options: UpdatePreferencesStoreOptions) {
    this.file = updatePreferencesPath(options.userData)
  }

  load(): Promise<UpdatePreferences> {
    this.loading ??= readJsonFile<unknown>(this.file, {}).then((raw) => {
      this.record = parseUpdatePreferences(raw)
      return { ...this.record }
    })
    return this.loading.then((value) => ({ ...value }))
  }

  async snapshot(): Promise<UpdatePreferences> {
    return { ...(await this.load()) }
  }

  /**
   * 写盘成功后才更新内存并返回新快照；写盘失败向上抛，调用方不得提前改变
   * UpdateService 的状态（避免界面与服务不一致）。
   */
  async setAutoCheck(enabled: boolean): Promise<UpdatePreferences> {
    await this.load()
    let result: UpdatePreferences | undefined
    const run = this.mutation.then(async () => {
      const current = this.record ?? { ...DEFAULT_UPDATE_PREFERENCES }
      if (current.autoCheck === enabled) {
        result = { ...current }
        return
      }
      const next: UpdatePreferences = { ...current, autoCheck: enabled }
      await writeJsonAtomic(this.file, next)
      this.record = next
      result = { ...next }
    })
    this.mutation = run.catch(() => undefined)
    await run
    return result ?? { ...(this.record ?? DEFAULT_UPDATE_PREFERENCES) }
  }
}
