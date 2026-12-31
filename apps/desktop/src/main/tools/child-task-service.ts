import { createHash, randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
  ChildTaskQueue,
  createFileChildTaskStore,
  type ChildTaskQueuePorts,
  type ChildTaskRecord,
  type ChildTaskScope,
  type ChildTaskStore,
} from '@aurora/agent-core'
import {
  nodeFileSystem,
  type ChildTaskInput,
  type ChildTasksRequest,
  type ChildTasksView,
} from '@aurora/shared'

interface ParentTask extends ChildTaskScope {
  workspaceId: string
  notes: Array<{ id: string; text: string }>
}

interface ChildTaskServiceOptions {
  directory: string
  enabled(): boolean
  workspace(sessionId: string): Promise<string | undefined>
  dispatch(
    input: Parameters<ChildTaskQueuePorts['dispatch']>[0],
    notes: readonly string[],
  ): ReturnType<ChildTaskQueuePorts['dispatch']>
  verify: ChildTaskQueuePorts['verify']
  publish(sessionId: string, summary: string): Promise<void>
  onError(error: unknown): void
}

function taskInputs(inputs: ChildTaskInput[]): ChildTaskInput[] {
  if (!Array.isArray(inputs) || inputs.length === 0 || inputs.length > 32) {
    throw new Error('请填写 1 至 32 个子任务。')
  }
  return inputs.map((input) => {
    if (
      !input ||
      !/^[A-Za-z0-9_-]{1,48}$/.test(input.id) ||
      typeof input.label !== 'string' ||
      !input.label.trim() ||
      input.label.length > 120 ||
      typeof input.prompt !== 'string' ||
      !input.prompt.trim() ||
      input.prompt.length > 8_000 ||
      !Array.isArray(input.dependencies) ||
      !input.dependencies.every((id) => typeof id === 'string') ||
      (input.agent !== undefined &&
        (typeof input.agent !== 'string' || !input.agent.trim() || input.agent.length > 120))
    ) {
      throw new Error('子任务格式无效，请核对编号、指令和依赖。')
    }
    return {
      id: input.id,
      label: input.label.trim(),
      prompt: input.prompt.trim(),
      dependencies: [...input.dependencies],
      ...(input.agent === undefined ? {} : { agent: input.agent.trim() }),
    }
  })
}

export class ChildTaskService {
  readonly #store: ChildTaskStore
  readonly #queue: ChildTaskQueue
  readonly #mutating = new Set<string>()
  readonly #recovery = new Map<string, Promise<ChildTaskRecord[]>>()
  readonly #recovered = new Set<string>()
  readonly #notices = new Map<string, string>()

  constructor(private readonly options: ChildTaskServiceOptions) {
    const forSession = (id: string) => createFileChildTaskStore(this.#graphs(id), nodeFileSystem)
    this.#store = {
      create: (scope, tasks) => forSession(scope.sessionId).create(scope, tasks),
      read: (scope) => forSession(scope.sessionId).read(scope),
      record: (scope, event) => forSession(scope.sessionId).record(scope, event),
    }
    this.#queue = new ChildTaskQueue({
      store: this.#store,
      current: async (scope) => {
        const parent = await this.#parent(scope.sessionId)
        return (
          parent?.jobId === scope.jobId &&
          parent.objectiveVersion === scope.objectiveVersion &&
          options.enabled() &&
          (await options.workspace(scope.sessionId)) === parent.workspaceId
        )
      },
      dispatch: async (input) => {
        const parent = await this.#parent(input.scope.sessionId)
        if (parent?.jobId !== input.scope.jobId) throw new Error('父任务已变化。')
        return options.dispatch(
          input,
          parent.notes.map(({ text }) => text),
        )
      },
      verify: options.verify,
    })
  }

  busy(sessionId: string): boolean {
    return this.#queue.busy(sessionId) || this.#mutating.has(sessionId)
  }

  shutdown(): Promise<void> {
    return this.#queue.shutdown()
  }

  async removeSession(id: string): Promise<void> {
    if (this.busy(id)) throw new Error('请等待子任务结束。')
    await rm(this.#graphs(id), { recursive: true, force: true })
    await nodeFileSystem.remove(this.#path(id))
    this.#notices.delete(id)
  }

  async handle(request: ChildTasksRequest): Promise<ChildTasksView> {
    const id = request?.sessionId
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,120}$/.test(id))
      throw new Error('会话 ID 无效。')
    if (request.action === 'list') return this.#view(id)
    if (request.action === 'wait') {
      const parent = await this.#parent(id)
      if (!parent || parent.jobId !== request.jobId) throw new Error('父任务已变化，请刷新。')
      await this.#queue.wait(parent)
      return this.#view(id)
    }
    if (this.#mutating.has(id)) throw new Error('该会话已有子任务操作。')
    this.#mutating.add(id)
    try {
      const parent = await this.#parent(id)
      if (request.action === 'create') {
        if (!this.options.enabled()) throw new Error('当前未启用子任务队列。')
        await this.#create(id, request.tasks, parent)
      } else {
        if (!parent || parent.jobId !== request.jobId) throw new Error('父任务已变化，请刷新。')
        if (request.action !== 'stop' && !this.options.enabled())
          throw new Error('当前未启用子任务队列。')
        await this.#operate(parent, request)
      }
    } finally {
      this.#mutating.delete(id)
    }
    return this.#view(id)
  }

  async #operate(
    parent: ParentTask,
    request: Exclude<ChildTasksRequest, { action: 'create' | 'list' }>,
  ): Promise<void> {
    const id = parent.sessionId
    switch (request.action) {
      case 'run': {
        if (this.#queue.busy(id)) throw new Error('子任务队列正在运行。')
        await this.#queue.recover(parent)
        this.#notices.delete(id)
        void this.#queue.run(parent).catch((error: unknown) => {
          this.#notices.set(id, error instanceof Error ? error.message : '子任务执行失败。')
          this.options.onError(error)
        })
        break
      }
      case 'stop':
        await this.#queue.stop(parent)
        break
      case 'accept': {
        await this.#recover(parent)
        const before = (await this.#store.read(parent))?.find(({ id }) => id === request.taskId)
        await this.#queue.accept(parent, request.taskId)
        if (before?.status === 'needs-review') {
          const records = await this.#store.read(parent)
          const completed = records?.filter(({ status }) => status === 'completed').length ?? 0
          await this.options
            .publish(
              id,
              `子任务 ${before.label ?? before.id} 核验通过（${completed}/${records?.length ?? 0}）。`,
            )
            .catch(this.options.onError)
        }
        break
      }
      case 'reconcile':
        await this.#recover(parent)
        await this.#queue.reconcile(parent, request.taskId)
        break
      case 'note':
        await this.#note(parent, request.messageId, request.text)
        break
      default:
        throw new Error('未知子任务操作。')
    }
  }

  async #note(parent: ParentTask, messageId: string, value: string): Promise<void> {
    if (this.#queue.busy(parent.sessionId)) throw new Error('请等待本轮结束后追加约束。')
    const text = typeof value === 'string' ? value.trim() : ''
    if (
      typeof messageId !== 'string' ||
      !/^[A-Za-z0-9_-]{1,100}$/.test(messageId) ||
      !text ||
      text.length > 1_000
    ) {
      throw new Error('请填写 1 至 1000 字的约束。')
    }
    const previous = parent.notes.find(({ id }) => id === messageId)
    if (previous) {
      if (previous.text !== text) throw new Error('同一条追加约束内容已变化。')
      return
    }
    if (parent.notes.length >= 32) throw new Error('追加约束已达上限，请新建任务。')
    await this.#save({ ...parent, notes: [...parent.notes, { id: messageId, text }] })
  }

  async #create(id: string, inputs: ChildTaskInput[], previous?: ParentTask): Promise<void> {
    if (this.#queue.busy(id)) throw new Error('请等待本轮结束后新建。')
    const tasks = taskInputs(inputs)
    const workspaceId = await this.options.workspace(id)
    if (!workspaceId) throw new Error('请绑定独立工作区并固定检验基线。')
    if (
      previous &&
      (await this.#recover(previous)).some(
        ({ status }) => status !== 'completed' && status !== 'cancelled' && status !== 'failed',
      )
    ) {
      throw new Error('请先停止原队列并处理待核对子任务。')
    }
    const parent: ParentTask = {
      sessionId: id,
      jobId: randomUUID(),
      objectiveVersion: (previous?.objectiveVersion ?? 0) + 1,
      workspaceId,
      notes: [],
    }
    await this.#store.create(
      parent,
      tasks.map((task) => ({ ...task, workspaceId })),
    )
    await this.#save(parent)
    this.#notices.delete(id)
  }

  #recover(parent: ParentTask): Promise<ChildTaskRecord[]> {
    const existing = this.#recovery.get(parent.jobId)
    if (existing) return existing
    if (this.#recovered.has(parent.jobId) || this.#queue.busy(parent.sessionId)) {
      return this.#store.read(parent).then((records) => records ?? [])
    }
    const pending = this.#queue
      .recover(parent)
      .then((records) => {
        this.#recovered.add(parent.jobId)
        return records
      })
      .finally(() => this.#recovery.delete(parent.jobId))
    this.#recovery.set(parent.jobId, pending)
    return pending
  }

  async #view(id: string): Promise<ChildTasksView> {
    const parent = await this.#parent(id)
    const tasks = parent ? await this.#recover(parent) : []
    const notice = this.#notices.get(id)
    return {
      enabled: this.options.enabled(),
      busy: this.busy(id),
      ...(parent === undefined
        ? {}
        : { jobId: parent.jobId, objectiveVersion: parent.objectiveVersion }),
      constraints: parent?.notes.map(({ text }) => text) ?? [],
      tasks: tasks.map((task) => ({
        id: task.id,
        label: task.label ?? task.id,
        dependencies: [...task.dependencies],
        status: task.status,
        ...(task.grant
          ? {
              access: task.grant.access,
              model: task.grant.model,
              ...(task.grant.modelFallback ? { modelFallback: true } : {}),
            }
          : {}),
        ...('report' in task && task.report ? { report: task.report.text } : {}),
      })),
      ...(notice === undefined ? {} : { notice }),
    }
  }

  #path(id: string): string {
    return join(this.options.directory, createHash('sha256').update(id).digest('hex') + '.json')
  }

  #graphs(id: string): string {
    return join(this.options.directory, 'graphs', createHash('sha256').update(id).digest('hex'))
  }

  async #parent(id: string): Promise<ParentTask | undefined> {
    const raw = await nodeFileSystem
      .readFile(this.#path(id))
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
        return undefined
      })
    if (raw === undefined) return undefined
    const parent = JSON.parse(raw) as ParentTask
    if (
      parent?.sessionId !== id ||
      !Array.isArray(parent.notes) ||
      typeof parent.workspaceId !== 'string'
    ) {
      throw new Error('子任务索引损坏。')
    }
    return parent
  }

  #save(parent: ParentTask): Promise<void> {
    return nodeFileSystem.writeFileAtomic(
      this.#path(parent.sessionId),
      JSON.stringify(parent) + '\n',
    )
  }
}
