/**
 * electron-updater 适配层（docs/09 §3）。
 *
 * 把 `autoUpdater` 收敛成 `UpdaterPort`：
 * - 只有**已打包**的应用才可用（electron-updater 依赖打包产物里的 `app-update.yml`）；
 * - 更新源只使用 Aurora Center（`<Center>/api/updates`），不再回退 GitHub；
 *   调试环境变量 `AURORA_UPDATE_FEED` 仅用于本地/发布自测；
 * - 更新说明来自 Center 当前发布记录 `/current`，不阻塞“发现新版本”；
 * - 下载进度转成百分比后推给 `UpdateService`。
 */
import { app } from 'electron'
import type { AppUpdater } from 'electron-updater'
import type { Logger } from '@aurora/shared'
import { parseCenterReleaseMetadata, resolveUpdateFeed, type UpdaterPort } from './updater.js'

/** 自测用：把更新源指到本地 HTTP 服务（必须是受信任的调试开关，默认不生效） */
export const UPDATE_FEED_ENV = 'AURORA_UPDATE_FEED'

export interface UpdaterPortOptions {
  /** 当前 Aurora Center 的公开更新地址（`<httpBase>/api/updates`） */
  centerFeed: () => string
  /** 前往 Aurora Center 网页的地址（设置页 / 更新弹窗链接） */
  centerReleaseUrl?: () => string | undefined
  /** 读取 `<feed>/current` 的 JSON（由主进程注入 netFetch，遵守代理设置） */
  fetchCenterMetadata?: (feed: string) => Promise<unknown>
}

export function createUpdaterPort(logger: Logger, options: UpdaterPortOptions): UpdaterPort {
  const overrideFeed = (process.env[UPDATE_FEED_ENV] ?? '').trim()
  /**
   * electron-updater **按需加载**（2026-10-04 性能轮）。
   *
   * 实测静态 `require('electron-updater')` 约 16MB RSS / 190ms；而它只在「已打包 +
   * 20s 后自动检查更新」或用户手动点检查时才用得到。未打包的 dev 进程因此完全不为它付费。
   * 进度监听也先记在本地 Set 里，等模块真正加载时再挂一条原生监听统一转发。
   */
  let autoUpdater: AppUpdater | null = null
  let loading: Promise<AppUpdater> | null = null
  const progressListeners = new Set<
    (progress: { percent: number; transferred: number; total: number }) => void
  >()

  const load = (): Promise<AppUpdater> => {
    if (autoUpdater !== null) return Promise.resolve(autoUpdater)
    loading ??= import('electron-updater').then((mod) => {
      const instance =
        (mod as unknown as { autoUpdater?: AppUpdater }).autoUpdater ??
        (mod as unknown as { default?: { autoUpdater?: AppUpdater } }).default?.autoUpdater
      if (instance === undefined) throw new Error('electron-updater 未导出 autoUpdater')
      instance.autoDownload = false
      // 关掉"退出时静默安装"：用户点了"安装并重启"才换版本，避免意外升级
      instance.autoInstallOnAppQuit = false
      instance.logger = {
        info: (message?: unknown) => logger.info('updater', { message: String(message) }),
        warn: (message?: unknown) => logger.warn('updater', { message: String(message) }),
        error: (message?: unknown) => logger.error('updater', { message: String(message) }),
        debug: (message?: unknown) => logger.debug('updater', { message: String(message) }),
      }
      instance.on('download-progress', (progress) => {
        for (const listener of progressListeners) {
          listener({
            percent: progress.percent ?? 0,
            transferred: progress.transferred ?? 0,
            total: progress.total ?? 0,
          })
        }
      })
      autoUpdater = instance
      return instance
    })
    return loading
  }

  const currentCenterFeed = (): string => {
    try {
      return options.centerFeed().trim()
    } catch {
      return ''
    }
  }

  return {
    isSupported: () => app.isPackaged,
    describeFeed: () => {
      if (overrideFeed !== '') return overrideFeed
      return 'Aurora Center'
    },
    describeReleaseUrl: () => {
      if (overrideFeed !== '') return undefined
      try {
        const url = options.centerReleaseUrl?.()
        return url !== undefined && url.trim() !== '' ? url : undefined
      } catch {
        return undefined
      }
    },
    async checkForUpdates() {
      const updater = await load()
      const feed = resolveUpdateFeed(overrideFeed, currentCenterFeed())
      if (feed === '') throw new Error('Aurora Center 更新地址无效')
      configureFeed(updater, feed, logger)
      const result = await updater.checkForUpdates()
      if (result === null || result === undefined) return null
      const version = result.updateInfo?.version ?? ''
      if (version === '') return null
      if (version === app.getVersion()) return null

      let releaseNotes: string | undefined
      let releaseDate: string | undefined
      if (options.fetchCenterMetadata !== undefined) {
        try {
          const metadata = parseCenterReleaseMetadata(await options.fetchCenterMetadata(feed))
          if (metadata?.version === version) {
            releaseNotes = metadata.releaseNotes
            releaseDate = metadata.publishedAt
          } else if (metadata !== undefined) {
            logger.warn('Center 当前发布记录与待更新版本不一致，省略本次说明', {
              available: version,
              current: metadata.version,
            })
          }
        } catch (error) {
          // 说明只是补充信息：接口超时 / 失败不能把“发现新版本”判成检查失败
          logger.warn('读取 Center 更新说明失败，省略说明', { error: String(error) })
        }
      }
      return {
        version,
        ...(releaseNotes === undefined ? {} : { releaseNotes }),
        ...(releaseDate === undefined ? {} : { releaseDate }),
      }
    },
    async downloadUpdate() {
      await (await load()).downloadUpdate()
    },
    quitAndInstall() {
      const install = (instance: AppUpdater): void => {
        // isSilent=false 让安装器显示进度；isForceRunAfter=true 安装后自动启动
        instance.quitAndInstall(false, true)
      }
      if (autoUpdater !== null) install(autoUpdater)
      else void load().then(install, () => undefined)
    },
    onDownloadProgress(listener) {
      progressListeners.add(listener)
      return () => progressListeners.delete(listener)
    },
  }
}

function configureFeed(updater: AppUpdater, feed: string, logger: Logger): void {
  logger.info('使用 Aurora Center 更新源', { feed })
  updater.setFeedURL({
    provider: 'generic',
    url: feed,
    channel: 'latest',
  })
}
