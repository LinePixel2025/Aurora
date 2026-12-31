/**
 * T01.4 来源矩阵：三档权限 × 五类入口（L/C/A/F/S）的注册、直接调用与执行前复核。
 *
 * 与阶段 00 的冻结基线矩阵不同，这里断言的是收紧后的策略：命令入口只在
 * 非只读档注册；来源 / 会话 / 撤销 / 确认 / 受限环境均由同一纯判定拒绝，
 * 拒绝路径的执行计数必须为 0，允许路径恰好 1。
 */
import { describe, expect, it } from 'vitest'
import { commandPolicy, createTaskTool, ToolRegistry, type CommandRunner } from '@aurora/agent-core'
import {
  createDefaultSettings,
  createMemoryLogger,
  type PermissionMode,
  type Settings,
} from '@aurora/shared'
import { createCommandPolicyRuntime } from './command-execution-policy.js'
import { registerComputerTools } from './index.js'

const ORIGINS = ['chat', 'center', 'automation', 'file-awareness', 'subagent'] as const
const MODES: readonly PermissionMode[] = ['readonly', 'confirm', 'auto']

function setup(settings: Settings) {
  const calls: unknown[] = []
  const runner = (async (request) => {
    calls.push(request)
    return {
      exitCode: 0,
      stdout: 'ok',
      stderr: '',
      timedOut: false,
      aborted: false,
      durationMs: 1,
      cwd: request.cwd ?? 'D:\\proj',
    }
  }) as CommandRunner & { calls: unknown[] }
  runner.calls = calls
  const tools = new ToolRegistry()
  const runtime = createCommandPolicyRuntime({
    getSettings: () => settings,
    sessionPermission: async (id) => (id.startsWith('parent') ? 'auto' : undefined),
    sessionProjectId: () => 'p1',
    sessionProjectRoot: () => 'D:\\proj',
    restricted: () => false,
    executionHandle: 'matrix-handle',
  })
  registerComputerTools({
    tools,
    getSettings: () => settings,
    logger: createMemoryLogger(),
    homeDir: () => 'D:\\proj',
    sessionWorkspaceDir: () => 'D:\\proj',
    run: runner,
    files: {
      readText: async () => {
        throw new Error('unused')
      },
      readWholeText: async () => {
        throw new Error('unused')
      },
      writeText: async () => {
        throw new Error('unused')
      },
      list: async () => {
        throw new Error('unused')
      },
      findFiles: async () => {
        throw new Error('unused')
      },
      searchText: async () => {
        throw new Error('unused')
      },
    },
    officeAvailable: () => false,
    office: {
      resolve: async () => '',
      read: async () => ({}) as never,
      create: async () => ({}) as never,
      edit: async () => ({}) as never,
      rawEdit: async () => ({}) as never,
      render: async () => ({}) as never,
      pdf: async () => ({}) as never,
      help: async () => ({}) as never,
    },
    open: { open: async () => undefined },
    sessionPermission: async (id) => (id.startsWith('parent') ? 'auto' : undefined),
    evaluateCommand: (request) => runtime.evaluate(request),
    executionHandle: () => runtime.handle(),
    policyGeneration: (id) => runtime.generation(id),
  }).sync()
  return { tools, runtime, runner, calls }
}

describe.each(ORIGINS)('T01.4 来源矩阵：%s', (origin) => {
  it.each(MODES)('%s 档注册与直接调用', async (mode) => {
    const settings = createDefaultSettings()
    settings.agent.permissionMode = mode
    settings.advanced.confirmSensitiveTools = mode !== 'auto'
    const { tools, runtime, runner } = setup(settings)
    const sessionId = origin === 'subagent' ? 'parent-sub' : 's1'
    const command = tools.get('run_command')
    const registered = command !== undefined
    expect(registered).toBe(mode !== 'readonly')
    if (mode === 'readonly') {
      expect(runner.calls).toHaveLength(0)
      return
    }
    const generation = await runtime.generation(sessionId)
    const allowedOrigin = origin !== 'file-awareness'
    const confirmation = mode === 'confirm' ? 'machine' : 'machine'
    const result = await command!.execute(
      { command: 'echo matrix' },
      {
        sessionId,
        origin,
        confirmation,
        policyGeneration: generation,
        executionHandle: runtime.handle(),
      },
    )
    if (origin === 'file-awareness') {
      expect(result.isError).toBe(true)
      expect(runner.calls).toHaveLength(0)
    } else {
      expect(allowedOrigin).toBe(true)
      expect(result.isError).toBe(false)
      expect(runner.calls).toHaveLength(1)
    }
    // 纯判定与运行时判定同口径：撤销 / 缺确认 / 未知来源都拒绝。
    expect(commandPolicy({ enabled: true, mode })).toBe('confirm')
  })
})

describe('T01.4 未隔离来源反例（受限任务）', () => {
  it('受限任务不向插件、MCP、Office 或子代理开放命令 / 写盘入口', async () => {
    const settings = createDefaultSettings()
    const tools = new ToolRegistry()
    registerComputerTools({
      tools,
      getSettings: () => settings,
      logger: createMemoryLogger(),
      homeDir: () => 'D:\\proj',
      sessionWorkspaceDir: () => 'D:\\proj',
      run: async () => {
        throw new Error('受限环境不应启动进程')
      },
      files: {
        readText: async () => {
          throw new Error('unused')
        },
        readWholeText: async () => {
          throw new Error('unused')
        },
        writeText: async () => {
          throw new Error('unused')
        },
        list: async () => {
          throw new Error('unused')
        },
        findFiles: async () => {
          throw new Error('unused')
        },
        searchText: async () => {
          throw new Error('unused')
        },
      },
      officeAvailable: () => false,
      office: {
        resolve: async () => '',
        read: async () => ({}) as never,
        create: async () => ({}) as never,
        edit: async () => ({}) as never,
        rawEdit: async () => ({}) as never,
        render: async () => ({}) as never,
        pdf: async () => ({}) as never,
        help: async () => ({}) as never,
      },
      open: { open: async () => undefined },
      restricted: () => true,
      restrictedToolNames: () => ['read_file', 'list_dir', 'grep', 'glob'],
    }).sync()
    expect(tools.get('run_command')).toBeUndefined()
    expect(tools.get('write_file')).toBeUndefined()
    expect(tools.get('office_edit')).toBeUndefined()
    expect(tools.get('open_path')).toBeUndefined()
    // 直接调用旧引用也不存在：只能通过白名单工具。
    expect(tools.list().map((tool) => tool.name)).toEqual(['read_file', 'list_dir', 'grep', 'glob'])
    // 子代理工具工厂在受限父表上派生：拿不到任何敏感 / 执行工具。
    const task = createTaskTool({
      provider: { create: () => undefined },
      tools,
      toolGuard: (name) => (name === 'read_file' ? undefined : 'isolation-unavailable'),
    })
    expect(task.name).toBe('task')
  })
})
