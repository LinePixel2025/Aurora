/**
 * 插件侧的本机文件传输类型（docs/14 §4.2）。
 *
 * 纯类型 + 常量，无 Node 依赖：主进程（宿主）、`plugin-host`（子进程 bootstrap）
 * 与插件开发套件共用同一份口径。
 *
 * 与渲染层看到的账本（`CenterFileTransferRecord`）**刻意同形**（字段名一致），
 * 但插件面多两块：进行中的进度快照，以及「发起一次局域网接收」的票据。
 */

/** 单次 `transfer.list` 返回的记录条数上限。 */
export const PLUGIN_TRANSFER_MAX_RECORDS = 200

/** 传输方向：上传到 Center / 从 Center 接收。 */
export type PluginTransferDirection = 'upload' | 'download'

/** 传输通道：Center HTTP 中转 / 局域网直传。 */
export type PluginTransferTransport = 'relay' | 'lan'

/**
 * 传输状态。
 *
 * `cancelled` 与 `failed` **必须分开**：用户主动取消不该显示成「接收失败」。
 */
export type PluginTransferState = 'active' | 'done' | 'failed' | 'cancelled'

/** 一条**已完成**的传输记录（账本口径，与渲染层同形）。 */
export interface PluginTransferRecord {
  id: string
  direction: PluginTransferDirection
  transport: PluginTransferTransport
  name: string
  size: number
  completedAt: string
  /** 本机源文件 / 落盘文件路径（插件可见绝对路径） */
  path?: string
  /** Center 文件索引 id（局域网直传没有） */
  fileId?: string
}

/** 一条**进行中**的传输快照。 */
export interface PluginTransferProgress {
  id: string
  direction: PluginTransferDirection
  transport: PluginTransferTransport
  name: string
  totalBytes: number
  receivedBytes: number
  bytesPerSecond: number
  startedAt: string
  state: PluginTransferState
  /** 失败原因（仅 `state === 'failed'` 时有） */
  error?: string
}

/**
 * 传输终态快照（`transfer.completed` 事件的载荷）。
 *
 * 在进度快照基础上补两个终态才有的字段：完成时间与落盘位置。
 */
export interface PluginTransferCompleted extends PluginTransferProgress {
  completedAt: string
  path?: string
  fileId?: string
}

/**
 * `transfer.prepare` 的回执：一次局域网接收的票据。
 *
 * 票据强制绑定**配置的 Center 同源**、5 分钟内有效、只允许一次写入，
 * 因此插件拿不到「向任意站点开一个接收口」的能力。
 */
export interface PluginTransferPrepared {
  urls: string[]
  token: string
  expiresAt: string
}
