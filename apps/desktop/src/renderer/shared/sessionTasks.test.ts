import { describe, expect, it } from 'vitest'
import type { AgentJob, AgentToolCall, TaskSidebarPreferences } from '@aurora/shared'
import type { ChatMessage } from './composables/chatRuntime.js'
import {
  pausedSidebarTasks,
  projectSessionTasks,
  sidebarTaskKind,
  sidebarTaskTitle,
} from './sessionTasks.js'

const NOW = '2026-12-25T00:00:00.000Z'
const ALL_VISIBLE: TaskSidebarPreferences = {
  terminal: true,
  subagent: true,
  browser: true,
  mcp: true,
  computer: true,
  office: true,
  file: true,
  other: true,
  archived: true,
}

function call(
  id: string,
  name: string,
  input?: unknown,
  state: AgentToolCall['state'] = 'running',
) {
  return { id, name, input, state }
}

function message(
  id: string,
  toolCalls: AgentToolCall[],
  role: ChatMessage['role'] = 'assistant',
): ChatMessage {
  return { id, role, content: '', createdAt: 1, toolCalls }
}

function job(id: string, status: AgentJob['status']): AgentJob {
  return {
    id,
    sessionId: 'main',
    status,
    origin: 'chat',
    text: `任务 ${id}`,
    round: 0,
    maxRounds: 512,
    stepsDone: [],
    todos: [],
    cursor: { nextRound: 0 },
    budget: { usedTokens: 0 },
    createdAt: NOW,
    updatedAt: NOW,
  }
}

describe('右栏任务标签页投影', () => {
  it('运行项在上，已结算项完成即归档到下方，新的在前', () => {
    const messages = [
      message('a0', [call('old', 'read_file', { path: 'old.ts' }, 'success')]),
      message('a1', [
        call('done', 'run_command', { command: 'pnpm test' }, 'success'),
        call('live', 'run_command', { command: 'pnpm dev' }, 'running'),
        call('failed', 'task', { description: '检查日志' }, 'error'),
      ]),
    ]
    const tasks = projectSessionTasks(messages, true)
    expect(tasks.running.map((task) => task.id)).toEqual(['live'])
    expect(tasks.archived.map((task) => task.id)).toEqual(['failed', 'done', 'old'])
    expect(tasks.archived[0]).toMatchObject({
      kind: 'subagent',
      state: 'error',
      title: '检查日志',
    })
    expect(tasks.archived[1]).toMatchObject({
      kind: 'terminal',
      state: 'success',
      title: '运行 pnpm test',
    })
    expect(tasks.archived[1]?.call.input).toEqual({ command: 'pnpm test' })
  })

  it('流式结束后不留假运行项，但已归档任务仍可回看', () => {
    const messages = [
      message('a1', [
        call('done', 'run_command', { command: 'dir' }, 'success'),
        call('stale', 'run_command', { command: 'pnpm dev' }, 'running'),
      ]),
    ]
    const tasks = projectSessionTasks(messages, false)
    expect(tasks.running).toEqual([])
    expect(tasks.archived.map((task) => task.id)).toEqual(['done'])
  })

  it('按设置过滤工具类型，并单独控制归档区，同时统计隐藏数量', () => {
    const messages = [
      message('a1', [
        call('terminal', 'run_command', { command: 'pnpm test' }, 'running'),
        call('file', 'read_file', { path: 'a.ts' }, 'running'),
        call('old-file', 'edit_file', { path: 'a.ts' }, 'success'),
        call('other', 'todo_write', {}, 'success'),
      ]),
    ]
    const filtered = projectSessionTasks(messages, true, { ...ALL_VISIBLE, file: false })
    expect(filtered.running.map((task) => task.id)).toEqual(['terminal'])
    expect(filtered.archived.map((task) => task.id)).toEqual(['other'])
    expect(filtered.hidden).toBe(2)

    const noArchive = projectSessionTasks(messages, true, {
      ...ALL_VISIBLE,
      archived: false,
    })
    expect(noArchive.running.map((task) => task.id)).toEqual(['file', 'terminal'])
    expect(noArchive.archived).toEqual([])
    expect(noArchive.hidden).toBe(2)
  })

  it('终端、子代理与 MCP 分类保持稳定', () => {
    const kindOf = (name: string) => sidebarTaskKind(name)
    expect(kindOf('run_command')).toBe('terminal')
    expect(kindOf('task')).toBe('subagent')
    expect(kindOf('mcp.github.search')).toBe('mcp')
    expect(kindOf('plugin.com.example.hello.say')).toBe('mcp')
  })

  it('标题复用既有语义，未知工具安全回落', () => {
    expect(sidebarTaskTitle(call('c', 'run_command', { command: 'pnpm test' }))).toBe(
      '运行 pnpm test',
    )
    expect(sidebarTaskTitle(call('c', 'task', { description: '检查测试覆盖' }))).toBe(
      '检查测试覆盖',
    )
    expect(sidebarTaskTitle(call('c', 'mcp.github.search', { q: 'aurora' }))).toBe(
      'mcp.github.search',
    )
    expect(sidebarTaskTitle(call('c', 'todo_write', {}))).toBe('更新任务清单')
    expect(sidebarTaskTitle(call('c', 'browser_open', {}))).toBe('打开浏览器')
  })

  it('仅 paused 的 Job 继续保留给用户处理', () => {
    expect(
      pausedSidebarTasks([job('done', 'done'), job('paused', 'paused'), job('error', 'error')]).map(
        (item) => item.id,
      ),
    ).toEqual(['paused'])
  })
})
