/**
 * 会话批量操作的共享执行口径（2026-12，docs/07 §2.3 / docs/08 §7）。
 *
 * 左栏与设置「会话管理」两处入口共用这里：**逐个**调用既有的
 * `chat:archiveSession` / `chat:deleteSession`，不新增 IPC 通道、不改配置 Schema。
 * - 逐个（串行）执行：单个会话失败不阻断其余项，且删除成功仍逐个广播
 *   `chat:sessionDeleted`（主进程既有行为，chat 窗口据此回落 / 重拉列表）；
 * - 不静默吞错：每项的结果收敛成 `SessionBatchOutcome`，调用方据此保留失败项选中并提示原因；
 * - `api` 可注入（缺省走 `window.aurora.chat`），纯逻辑单测不需要真实 Electron。
 */
import type { Result } from '@aurora/shared'

export interface SessionBatchFailure {
  id: string
  message: string
}

export interface SessionBatchOutcome {
  /** 已成功处理（真正写入 / 删除）的会话 id，保持入参顺序 */
  succeeded: string[]
  /** 失败项及首条可读原因 */
  failed: SessionBatchFailure[]
}

export interface SessionBatchApi {
  archiveSession(request: { sessionId: string; archived: boolean }): Promise<Result<unknown>>
  deleteSession(sessionId: string): Promise<Result<unknown>>
}

export interface SessionBatchSummary {
  tone: 'ok' | 'error'
  text: string
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function uniqueIds(ids: readonly string[]): string[] {
  return Array.from(new Set(ids))
}

async function runEach(
  ids: readonly string[],
  run: (id: string) => Promise<Result<unknown>>,
): Promise<SessionBatchOutcome> {
  const succeeded: string[] = []
  const failed: SessionBatchFailure[] = []
  for (const id of uniqueIds(ids)) {
    try {
      const result = await run(id)
      if (result.ok) succeeded.push(id)
      else failed.push({ id, message: result.message })
    } catch (error) {
      failed.push({ id, message: messageOf(error) })
    }
  }
  return { succeeded, failed }
}

function defaultApi(): SessionBatchApi {
  return window.aurora.chat
}

/** 批量归档 / 取消归档（幂等；`archived` 是目标状态） */
export async function archiveSessionsBatch(
  ids: readonly string[],
  archived: boolean,
  api: SessionBatchApi = defaultApi(),
): Promise<SessionBatchOutcome> {
  return runEach(ids, (sessionId) => api.archiveSession({ sessionId, archived }))
}

/** 批量删除（不可逆；主进程仍逐个守住「有 running 任务」的会话并拒绝） */
export async function deleteSessionsBatch(
  ids: readonly string[],
  api: SessionBatchApi = defaultApi(),
): Promise<SessionBatchOutcome> {
  return runEach(ids, (sessionId) => api.deleteSession(sessionId))
}

/**
 * 把批量结果收敛成一句用户可读的回执：
 * 全成功 → 成功文案；全失败 → `<动作>失败：<首条原因>`；
 * 部分失败 → `已<动作> N 个会话，M 个失败：<首条原因>`（失败项由调用方保留选中）。
 */
export function summarizeSessionBatchOutcome(
  verb: string,
  outcome: SessionBatchOutcome,
): SessionBatchSummary {
  const done = outcome.succeeded.length
  const failed = outcome.failed.length
  if (failed === 0) return { tone: 'ok', text: `已${verb} ${done} 个会话` }
  const reason = outcome.failed[0]?.message ?? '未知错误'
  if (done === 0) return { tone: 'error', text: `${verb}失败：${reason}` }
  return { tone: 'error', text: `已${verb} ${done} 个会话，${failed} 个失败：${reason}` }
}
