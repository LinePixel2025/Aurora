/**
 * 远程续跑按钮的可用性纯判定（阶段 03 T03.6，docs/12 §6.6）。
 *
 * 与组件解耦，便于单测：只有在「对端在线 + 对端声明 resumeJob 能力 + 任务已暂停且
 * 未处于待核对」时才显示「继续」；其余状态都返回一句「回桌面处理」的提示。
 * 旧网页不调用本模块，仍只读原有状态；旧客户端缺省 `resumeJob = false` 时同样落到
 * 「无能力」提示，不渲染按钮。
 */
import type { ClientStatus, JobSummary } from '@aurora/shared'

export interface RemoteResumeState {
  /** 是否可点「继续」 */
  canResume: boolean
  /** 不可续跑时显示给用户的原因（空串 = 可续跑） */
  hint: string
}

export function remoteResumeState(input: {
  job: JobSummary
  /** 对端最近一次 ClientStatus 快照；null / undefined = 还没收到快照 */
  status: ClientStatus | null | undefined
  /** 对端是否在线（clients 快照里的 online 位） */
  online: boolean
}): RemoteResumeState {
  const { job, status, online } = input
  if (job.status !== 'paused') {
    if (job.status === 'running') return { canResume: false, hint: '任务正在运行，无需续跑' }
    return { canResume: false, hint: '任务已结束，不能再续跑' }
  }
  if (job.pendingReason === 'needs-reconcile') {
    return { canResume: false, hint: '需先在桌面核对上次操作，请回桌面处理' }
  }
  if (!online) {
    return { canResume: false, hint: '设备已离线，请回桌面继续' }
  }
  if (status === null || status === undefined || status.center.resumeJob !== true) {
    return {
      canResume: false,
      hint: '当前客户端版本不支持远程续跑，请回桌面继续或升级客户端',
    }
  }
  if (status.center.allowRemoteSession === false) {
    return { canResume: false, hint: '该设备已关闭远程会话，请回桌面继续' }
  }
  return { canResume: true, hint: '' }
}
