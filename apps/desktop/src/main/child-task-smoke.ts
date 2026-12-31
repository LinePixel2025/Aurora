import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { BrowserWindow } from 'electron'
import type { AgentProviderFactory, ToolRegistry } from '@aurora/agent-core'
import type { ChildTaskInput, ChildTasksRequest, ChildTasksView, Result } from '@aurora/shared'

export const childTaskSmokeProvider: AgentProviderFactory = {
  create: () => ({
    model: 'offline-fallback',
    contextWindow: 8192,
    maxOutputTokens: 2048,
    provider: {
      id: 'stage08-stub',
      async *chat(request, signal) {
        const prompt =
          [...request.messages].reverse().find(({ role }) => role === 'user')?.content ?? ''
        const results = request.messages.filter(({ role }) => role === 'tool')
        if (prompt.includes('STAGE08_WAIT')) {
          if (signal && !signal.aborted) {
            await new Promise<void>((resolve) =>
              signal.addEventListener('abort', () => resolve(), { once: true }),
            )
          }
        } else if (
          (prompt.includes('STAGE08_WRITE') || prompt.includes('STAGE08_TEST_FAIL')) &&
          results.length === 0
        ) {
          const file = prompt.includes('STAGE08_TEST_FAIL')
            ? { path: 'source.ts', content: 'export const auroraStageSeven = 7\n' }
            : { path: 'child-task-result.txt', content: 'prepared' }
          yield {
            type: 'tool_call',
            call: { id: 'write', name: 'write_file', arguments: JSON.stringify(file) },
          }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        if (prompt.includes('STAGE08_WRITE') && results.length === 1) {
          yield {
            type: 'tool_call',
            call: {
              id: 'isolated-command',
              name: 'run_command',
              arguments: '{"command":"node --version"}',
            },
          }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        const commandPassed = results.some(({ content }) => /退出码：0\b/.test(content))
        yield {
          type: 'text',
          delta: commandPassed
            ? '命令在隔离环境返回退出码 0。'
            : prompt.includes('STAGE08_WRITE')
              ? (results.at(-1)?.content?.slice(0, 400) ?? '命令未返回结果。')
              : '已返回子任务结果。',
        }
        yield { type: 'done', finishReason: 'stop' }
      },
    },
  }),
}

type Operation = ChildTasksRequest extends infer Request
  ? Request extends ChildTasksRequest
    ? Omit<Request, 'sessionId'>
    : never
  : never

export async function runChildTaskSmoke(input: {
  window: BrowserWindow
  sessionId: string
  directory: string
  tools: ToolRegistry
  activate(): void
  record(name: string, pass: boolean): void
}): Promise<void> {
  const invoke = (operation: Operation) =>
    input.window.webContents.executeJavaScript(
      `window.aurora.chat.childTasks(${JSON.stringify({ ...operation, sessionId: input.sessionId })})`,
    ) as Promise<Result<ChildTasksView>>
  const wait = async (check: (view: ChildTasksView) => boolean) => {
    const until = Date.now() + 20_000
    while (Date.now() < until) {
      const view = await invoke({ action: 'list' })
      if (!view.ok) throw new Error(view.message)
      if (check(view.value)) return view.value
      if (view.value.notice) throw new Error(view.value.notice)
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    throw new Error('Timed out waiting for the child-task view')
  }
  const create = async (tasks: ChildTaskInput[]) => {
    const response = await invoke({ action: 'create', tasks })
    if (!response.ok || !response.value.jobId)
      throw new Error(response.ok ? 'No job' : response.message)
    return response.value.jobId
  }
  const capture = async (file: string, state: string) => {
    const seen = await input.window.webContents.executeJavaScript(`(async () => {
      for(let n=0;n<40;n++) {
        if (!document.querySelector('[data-field="chat.subagent-page"]')) document.querySelector('[data-field="chat.subagent-item"]')?.click();
        if (document.querySelector('[data-task-state="${state}"]')) return true;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      return false;
    })()`)
    if (!seen) return false
    await mkdir(input.directory, { recursive: true })
    const png = (await input.window.webContents.capturePage()).toPNG()
    await writeFile(join(input.directory, file), png)
    return png.length > 1000
  }

  const jobId = await create([
    {
      id: 'write',
      label: '写入工作区',
      agent: 'smoke-worker',
      prompt: 'STAGE08_WRITE',
      dependencies: [],
    },
    { id: 'read', label: '汇总结果', prompt: 'STAGE08_READ', dependencies: ['write'] },
  ])
  input.activate()
  const registered = await wait((view) => view.tasks.length === 2)
  input.record(
    'child task registered before execution and dependency waits',
    registered.tasks.map(({ status }) => status).join(',') === 'ready,waiting',
  )
  const note = {
    action: 'note' as const,
    jobId,
    messageId: 'edit-1',
    text: 'Keep tests unchanged.',
  }
  await invoke(note)
  await invoke(note)
  input.record(
    'constraints are deduplicated by the message ID',
    (await wait((view) => view.constraints.length === 1)).constraints[0] === note.text,
  )
  await invoke({ action: 'run', jobId })
  const review = await wait(
    (view) => view.tasks[0]?.status === 'needs-review' || view.tasks[0]?.status === 'failed',
  )
  input.record(
    'worktree write and isolated command await proof with actual access and fallback',
    review.tasks[0]?.status === 'needs-review' &&
      review.tasks[0]?.access === 'execute' &&
      review.tasks[0]?.report?.includes('命令在隔离环境返回退出码 0') === true &&
      review.tasks[0]?.modelFallback === true &&
      review.tasks[1]?.status === 'waiting',
  )
  input.record(
    'queue review screenshot with fallback',
    await capture('child-tasks-review.png', 'needs-review'),
  )
  const write = input.tools.get('write_file')
  await write?.execute(
    { path: 'source.ts', content: 'export const auroraStageSeven = 7\n' },
    { sessionId: input.sessionId },
  )
  const stale = await invoke({ action: 'accept', jobId, taskId: 'write' })
  input.record('changed workspace cannot accept an old report', !stale.ok)
  await write?.execute(
    { path: 'source.ts', content: 'export const auroraStageSeven = 42\n' },
    { sessionId: input.sessionId },
  )
  const accepted = await invoke({ action: 'accept', jobId, taskId: 'write' })
  input.record(
    'real AppContainer check unlocks the dependency',
    accepted.ok && accepted.value.tasks[1]?.status === 'ready',
  )
  await invoke({ action: 'run', jobId })
  await wait((view) => view.tasks[1]?.status === 'needs-review')
  const completed = await invoke({ action: 'accept', jobId, taskId: 'read' })
  input.record(
    'all tasks accept only after independent checks',
    completed.ok && completed.value.tasks.every(({ status }) => status === 'completed'),
  )

  const cancelledId = await create([
    { id: 'wait', label: '中途停止', prompt: 'STAGE08_WAIT', dependencies: [] },
  ])
  await invoke({ action: 'run', jobId: cancelledId })
  await wait((view) => view.tasks[0]?.status === 'running')
  const stopped = await invoke({ action: 'stop', jobId: cancelledId })
  input.record(
    'stopped task releases the queue and remains cancelled',
    stopped.ok && !stopped.value.busy && stopped.value.tasks[0]?.status === 'cancelled',
  )
  input.record(
    'queue cancellation screenshot',
    await capture('child-tasks-cancelled.png', 'cancelled'),
  )

  const badId = await create([
    {
      id: 'bad',
      label: '失败的外部检查',
      agent: 'smoke-worker',
      prompt: 'STAGE08_TEST_FAIL',
      dependencies: [],
    },
  ])
  await invoke({ action: 'run', jobId: badId })
  await wait((view) => view.tasks[0]?.status === 'needs-review')
  const bad = await invoke({ action: 'accept', jobId: badId, taskId: 'bad' })
  const unaccepted = await wait((view) => view.tasks[0]?.status === 'needs-review')
  input.record(
    'unchanged report snapshot with a real test failure is not accepted',
    !bad.ok && unaccepted.tasks[0]?.status === 'needs-review',
  )
}
