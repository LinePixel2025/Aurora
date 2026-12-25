/**
 * 右栏「任务」标签页的纯投影（docs/07 §2.3）。
 *
 * 工具调用仍以会话消息里的 AgentToolCall 为唯一事实来源，这里不另存一份任务状态：
 * - running：本轮仍在执行的工具调用，显示在标签页上方；
 * - archived：所有已结算（成功 / 失败）的工具调用，新的在前，显示在标签页下方；
 * - paused Job：需要用户处理的暂停项，继续提供「继续 / 取消」。
 *
 * 刷新 / 重启后，历史调用仍可从会话消息重建；普通任务不再挤占主界面其它区域。
 */
import type { AgentJob, AgentToolCall, TaskSidebarPreferences } from '@aurora/shared'
import type { ChatMessage } from './composables/chatRuntime.js'
import { toolLabelOf } from '@aurora/shared/browser'
import { parseTaskInput } from './agentTodo.js'

export type SidebarTaskKind =
  'terminal' | 'subagent' | 'mcp' | 'browser' | 'computer' | 'office' | 'file' | 'tool'

export interface SidebarTask {
  id: string
  messageId: string
  toolName: string
  kind: SidebarTaskKind
  title: string
  state: AgentToolCall['state']
  call: AgentToolCall
}

export interface SessionTaskProjection {
  running: SidebarTask[]
  archived: SidebarTask[]
  /** 当前会话里因设置筛选而未展示的任务数（用于空态解释，不泄露隐藏内容）。 */
  hidden: number
}

const TITLE_FALLBACK_MAX = 56
const EXTRA_TITLES: Record<string, string> = {
  todo_write: '更新任务清单',
  todo_read: '读取任务清单',
  ask_user: '询问用户',
  browser_open: '打开浏览器',
  browser_snapshot: '读取页面',
  browser_act: '操作网页',
  browser_read: '读取网页',
  browser_wait: '等待网页',
  browser_screenshot: '网页截图',
  browser_eval: '执行页面脚本',
  browser_close: '关闭浏览器',
  computer_screenshot: '截取屏幕',
  computer_mouse: '操作鼠标',
  computer_keyboard: '输入键盘',
  computer_window: '查看窗口',
  computer_ui: '查看界面',
  computer_wait: '等待界面',
  computer_stop: '停止电脑操作',
}

function clipTitle(text: string): string {
  const compact = text.trim().replace(/\s+/g, ' ')
  if (compact === '') return ''
  return compact.length > TITLE_FALLBACK_MAX ? `${compact.slice(0, TITLE_FALLBACK_MAX)}…` : compact
}

/** 工具调用 → 标签页单行标题；沿用对话工具行的既有语义，解析失败只回落工具名。 */
export function sidebarTaskTitle(call: Pick<AgentToolCall, 'name' | 'input'>): string {
  if (call.name === 'task') {
    const task = parseTaskInput(call.input)
    const title = clipTitle(task?.description || task?.prompt || '')
    return title || '子代理'
  }
  const label = toolLabelOf(call.name, call.input)
  if (label !== null)
    return label.object === undefined ? label.verb : `${label.verb} ${label.object}`
  const extra = EXTRA_TITLES[call.name]
  if (extra !== undefined) return extra
  return call.name
}

export function sidebarTaskKind(toolName: string): SidebarTaskKind {
  if (toolName === 'run_command') return 'terminal'
  if (toolName === 'task') return 'subagent'
  if (toolName.startsWith('mcp.') || toolName.startsWith('plugin.')) return 'mcp'
  if (toolName.startsWith('browser_')) return 'browser'
  if (toolName.startsWith('computer_')) return 'computer'
  if (toolName.startsWith('office_')) return 'office'
  if (
    toolName === 'read_file' ||
    toolName === 'write_file' ||
    toolName === 'edit_file' ||
    toolName === 'list_dir' ||
    toolName === 'open_path' ||
    toolName === 'grep' ||
    toolName === 'glob'
  ) {
    return 'file'
  }
  return 'tool'
}

/**
 * 任务标签页的上下两区。新的在前；running 以当前流式态为准，流式已结束时不留假运行项。
 * 已结算项从会话消息重建，因此完成即归档，刷新后也能在标签页下方回看。
 */
export function projectSessionTasks(
  messages: readonly ChatMessage[],
  streaming: boolean,
  preferences?: TaskSidebarPreferences,
): SessionTaskProjection {
  const newestFirst: SidebarTask[] = []
  for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex -= 1) {
    const message = messages[messageIndex]
    if (message?.toolCalls === undefined) continue
    for (let callIndex = message.toolCalls.length - 1; callIndex >= 0; callIndex -= 1) {
      const call = message.toolCalls[callIndex]
      if (call === undefined) continue
      newestFirst.push({
        id: call.id,
        messageId: message.id,
        toolName: call.name,
        kind: sidebarTaskKind(call.name),
        title: sidebarTaskTitle(call),
        state: call.state,
        call,
      })
    }
  }
  const visibleByKind = (task: SidebarTask): boolean => {
    if (preferences === undefined) return true
    const key = task.kind === 'tool' ? 'other' : task.kind
    return preferences[key]
  }
  const runningCandidates = streaming ? newestFirst.filter((task) => task.state === 'running') : []
  const running = runningCandidates.filter(visibleByKind)
  const archivedCandidates = newestFirst.filter((task) => task.state !== 'running')
  const archivedVisible =
    preferences?.archived === false ? [] : archivedCandidates.filter(visibleByKind)
  return {
    running,
    archived: archivedVisible,
    hidden:
      runningCandidates.length -
      running.length +
      archivedCandidates.length -
      archivedVisible.length,
  }
}

/** 暂停任务需要用户处理，放在任务标签页顶部；按最近更新倒序。 */
export function pausedSidebarTasks(jobs: readonly AgentJob[]): AgentJob[] {
  return jobs
    .filter((job) => job.status === 'paused')
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
}
