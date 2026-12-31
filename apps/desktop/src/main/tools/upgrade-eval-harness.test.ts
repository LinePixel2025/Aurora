/**
 * T02.3 隔离装配夹具测试：真实 KernelAgentHost / 工具注册器 / 文件端口 / 命令运行器，
 * 注入桩 provider 与桩确认；每次独立临时 userData 与工作区，不读真实配置、不联网。
 */
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SessionStore } from '@aurora/agent-core'
import { createEvalHarness } from './upgrade-eval-harness.js'

const call = (id: string, name: string, args: object) => ({
  id,
  name,
  arguments: JSON.stringify(args),
})

const READONLY_COMPUTER_TOOLS = ['glob', 'grep', 'list_dir', 'read_file'] as const

describe('T02.3 隔离装配夹具', () => {
  it('三档权限的注册矩阵与 00 基线一致，且每次 sync 现读设置', async () => {
    const harness = await createEvalHarness({ mode: 'readonly' })
    try {
      const readonly = harness.toolNames()
      // 只读档：写 / 执行 / 打开类工具一个都不注册
      for (const name of ['write_file', 'edit_file', 'run_command', 'open_path']) {
        expect(harness.tools.get(name)).toBeUndefined()
      }
      // 只读仍保留只读电脑操控工具与内核工具（todo_write 被摘）
      for (const name of READONLY_COMPUTER_TOOLS) expect(readonly).toContain(name)
      expect(readonly).toContain('todo_read')
      expect(readonly).toContain('task')
      expect(readonly).not.toContain('todo_write')
      // Office 在 00 口径下不模拟：三档都不注册 office_*
      expect(readonly.some((name) => name.startsWith('office_'))).toBe(false)

      // 改档位后重新 sync 立即生效（无重启）
      harness.settings.agent.permissionMode = 'confirm'
      harness.settings.advanced.confirmSensitiveTools = true
      harness.syncTools()
      const confirm = harness.toolNames()
      for (const name of ['write_file', 'edit_file', 'run_command', 'open_path']) {
        expect(harness.tools.get(name)).toBeDefined()
      }
      expect(confirm).toContain('todo_write')

      harness.settings.agent.permissionMode = 'auto'
      harness.syncTools()
      expect(harness.toolNames()).toEqual(confirm)
    } finally {
      await harness.cleanup()
    }
  })

  it('auto 档真实调用：write_file / read_file / run_command 产生外部结果并可关联到会话与 job', async () => {
    const harness = await createEvalHarness({
      mode: 'auto',
      sessionId: 'eval-real',
      rounds: ({ workspace }) => [
        {
          toolCalls: [
            call('w1', 'write_file', {
              path: join(workspace, 'out', 'a.txt'),
              content: 'hello-eval',
            }),
            call('r1', 'read_file', { path: join(workspace, 'out', 'a.txt') }),
            call('c1', 'run_command', {
              command: 'node -e "console.log(12345)"',
              cwd: workspace,
            }),
          ],
        },
        { text: 'done' },
      ],
    })
    try {
      const sent = await harness.send('run the tasks')
      await harness.waitForDone()
      await harness.flush()

      // 外部结果：真实文件写入、命令真实输出
      expect(await readFile(join(harness.workspace, 'out', 'a.txt'), 'utf8')).toBe('hello-eval')
      const terminal = harness.events.filter((e) => e.type === 'done' || e.type === 'error')
      expect(terminal).toHaveLength(1)
      expect(terminal[0]).toMatchObject({ type: 'done', requestId: sent.requestId })

      // 工具调用与结果日志可关联：provider 第 2 轮收到的 tool 消息带三个调用 id
      expect(harness.provider.calls).toHaveLength(2)
      const toolMessages = harness.provider.calls[1]!.messages.filter((m) => m.role === 'tool')
      expect(toolMessages.map((m) => m.toolCallId)).toEqual(['w1', 'r1', 'c1'])
      expect(toolMessages[1]!.content).toContain('hello-eval')
      expect(toolMessages[2]!.content).toContain('12345')

      // 工具面里确实有生产工具（不是简化表）
      const names = harness.provider.calls[0]!.tools?.map((t) => t.name) ?? []
      expect(names).toContain('write_file')
      expect(names).toContain('read_file')
      expect(names).toContain('run_command')
      expect(names).toContain('grep')
      expect(names).toContain('task')
      expect(names).toContain('todo_write')

      // 会话落盘：重新打开 SessionStore 能读到工具消息，归属到本会话
      const stored = await new SessionStore({ dir: join(harness.userData, 'sessions') }).get(
        'eval-real',
      )
      expect(stored.filter((m) => m.role === 'tool').map((m) => m.toolCallId)).toEqual([
        'w1',
        'r1',
        'c1',
      ])
      // 用户原文只入历史一次
      expect(stored.filter((m) => m.role === 'user')).toHaveLength(1)

      // job 落盘：按会话列出并处于终态
      const jobs = await harness.jobs.list({ sessionId: 'eval-real' })
      expect(jobs.length).toBeGreaterThanOrEqual(1)
      expect(jobs.some((job) => job.requestId === sent.requestId && job.status === 'done')).toBe(
        true,
      )
    } finally {
      await harness.cleanup()
    }
  })

  it('confirm 档：根内写入免确认；根外写入拒绝时无副作用，允许后恰好执行一次', async () => {
    const harness = await createEvalHarness({
      mode: 'confirm',
      sessionId: 'eval-confirm',
      confirmDecision: false,
      rounds: ({ root, workspace }) => [
        // 第一次：根内写入 → 既有语义「根内免确认」，直接执行且不弹确认
        {
          toolCalls: [
            call('w-in', 'write_file', { path: join(workspace, 'inside.txt'), content: 'in' }),
          ],
        },
        { text: 'in' },
        // 第二次：根外写入 → 弹确认，桩拒绝 → 无副作用
        {
          toolCalls: [
            call('w-out', 'write_file', { path: join(root, 'denied.txt'), content: 'denied' }),
          ],
        },
        { text: 'denied' },
        // 第三次：同一根外写入，改为允许 → 恰好写入一次
        {
          toolCalls: [
            call('w-out-2', 'write_file', { path: join(root, 'allowed.txt'), content: 'allowed' }),
          ],
        },
        { text: 'allowed' },
      ],
    })
    try {
      await harness.send('first')
      await harness.waitForDone()
      expect(harness.confirmRequests).toHaveLength(0)
      expect(await readFile(join(harness.workspace, 'inside.txt'), 'utf8')).toBe('in')

      await harness.send('second')
      await harness.waitForDone()
      expect(harness.confirmRequests).toHaveLength(1)
      expect(harness.confirmRequests[0]).toMatchObject({ toolName: 'write_file' })
      await expect(stat(join(harness.root, 'denied.txt'))).rejects.toMatchObject({
        code: 'ENOENT',
      })

      harness.setConfirmDecision(true)
      await harness.send('third')
      await harness.waitForDone()
      expect(harness.confirmRequests).toHaveLength(2)
      expect(await readFile(join(harness.root, 'allowed.txt'), 'utf8')).toBe('allowed')
      // 允许后恰好执行一次：第三轮的 write_file 工具结果只有一条成功回执
      const thirdRoundTools = harness.provider.calls[5]!.messages.filter((m) => m.role === 'tool')
      expect(thirdRoundTools.filter((m) => m.toolCallId === 'w-out-2')).toHaveLength(1)
      expect(thirdRoundTools.at(-1)!.content).toContain('allowed')
    } finally {
      await harness.cleanup()
    }
  })

  it('只读档写工具不可达（调用返回不存在且无副作用）；confirm 档拒绝的根外写入不落盘', async () => {
    const readonly = await createEvalHarness({
      mode: 'readonly',
      sessionId: 'eval-ro',
      rounds: [
        { toolCalls: [call('w1', 'write_file', { path: 'x.txt', content: 'x' })] },
        { text: 'ok' },
      ],
    })
    try {
      await readonly.send('write')
      await readonly.waitForDone()
      const tools = readonly.provider.calls[0]!.tools?.map((t) => t.name) ?? []
      expect(tools).not.toContain('write_file')
      expect(tools).not.toContain('run_command')
      const reply = readonly.provider.calls[1]!.messages.filter((m) => m.role === 'tool')
      expect(reply[0]!.content).toMatch(/不存在|不可用|未找到/)
      await expect(stat(join(readonly.workspace, 'x.txt'))).rejects.toMatchObject({
        code: 'ENOENT',
      })
    } finally {
      await readonly.cleanup()
    }
  })

  it('cleanup 幂等、校验 .owner，篡改标记时拒绝删除', async () => {
    const harness = await createEvalHarness({ mode: 'auto' })
    const root = harness.root
    const marker = join(root, '.owner')
    const original = await readFile(marker, 'utf8')
    try {
      await writeFile(marker, 'foreign', 'utf8')
      await expect(harness.cleanup()).rejects.toThrow(/归属标记/)
      expect((await stat(root)).isDirectory()).toBe(true)
    } finally {
      await writeFile(marker, original, 'utf8')
    }
    await harness.cleanup()
    await expect(stat(root)).rejects.toMatchObject({ code: 'ENOENT' })
    await harness.cleanup()
  })

  it('两次夹具各自独立、清理互不影响，且不读取个人配置', async () => {
    const first = await createEvalHarness({ mode: 'auto' })
    const second = await createEvalHarness({ mode: 'auto' })
    try {
      expect(first.root).not.toBe(second.root)
      expect(first.settings.agent.tools.terminal.shell).toBe('cmd')
      expect(first.settings.agent.tools.workspaceDir).toBe(first.workspace)
      expect(first.userData.startsWith(first.root)).toBe(true)
      await mkdir(join(first.workspace, 'sub'), { recursive: true })
      await writeFile(join(first.workspace, 'sub', 'a.txt'), 'a', 'utf8')
      await first.cleanup()
      await expect(stat(first.root)).rejects.toMatchObject({ code: 'ENOENT' })
      expect((await stat(second.workspace)).isDirectory()).toBe(true)
    } finally {
      await second.cleanup()
    }
  })
})
