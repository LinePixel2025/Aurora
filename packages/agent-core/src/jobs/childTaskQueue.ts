import { randomUUID } from 'node:crypto'
import type {
  ChildTaskGrant,
  ChildTaskRecord,
  ChildTaskReport,
  ChildTaskScope,
  ChildTaskStore,
} from './childTasks.js'

interface QueueRun {
  scope: ChildTaskScope
  controller: AbortController
  settled: Promise<void>
}

export interface ChildTaskQueuePorts {
  store: ChildTaskStore
  current(scope: ChildTaskScope): boolean | Promise<boolean>
  dispatch(input: {
    scope: ChildTaskScope
    task: ChildTaskRecord
    attemptId: string
    signal: AbortSignal
    begin(grant: ChildTaskGrant): Promise<void>
    settle(report?: ChildTaskReport): Promise<void>
  }): Promise<ChildTaskReport | undefined>
  verify(
    scope: ChildTaskScope,
    task: ChildTaskRecord,
    signal: AbortSignal,
  ): Promise<{ version: string; evidenceIds: string[] } | undefined>
}

export class ChildTaskQueue {
  readonly #operations = new Map<string, QueueRun>()

  constructor(private readonly ports: ChildTaskQueuePorts) {}

  busy(sessionId: string): boolean {
    return this.#operations.has(sessionId)
  }

  async wait(scope: ChildTaskScope): Promise<void> {
    const live = this.#operations.get(scope.sessionId)
    if (!live) return
    if (
      live.scope.jobId !== scope.jobId ||
      live.scope.objectiveVersion !== scope.objectiveVersion
    ) {
      throw new Error('子任务已切换，请刷新。')
    }
    await live.settled
  }

  async recover(scope: ChildTaskScope): Promise<ChildTaskRecord[]> {
    if (this.busy(scope.sessionId)) return this.#read(scope)
    await this.#operate(scope, async () => {
      for (const task of await this.#read(scope)) {
        if (task.status === 'running') {
          await this.ports.store.record(scope, {
            type: 'interrupt',
            taskId: task.id,
            attemptId: task.attemptId,
          })
        }
      }
    })
    return this.#read(scope)
  }

  run(scope: ChildTaskScope): Promise<void> {
    return this.#operate(scope, async (signal) => {
      await this.#requireCurrent(scope, signal)
      await this.#dispatchReady(scope, signal)
    })
  }

  accept(scope: ChildTaskScope, taskId: string): Promise<void> {
    return this.#operate(scope, async (signal) => {
      await this.#requireCurrent(scope, signal)
      const task = (await this.#read(scope)).find(({ id }) => id === taskId)
      if (task?.status === 'completed') return
      if (task?.status !== 'needs-review' || !task.reportId || !task.report) {
        throw new Error('该子任务尚无可核验结果。')
      }
      const observation = await this.ports.verify(scope, task, signal)
      await this.#requireCurrent(scope, signal)
      if (
        !observation ||
        observation.version !== task.report.version ||
        observation.evidenceIds.length === 0
      ) {
        throw new Error('核验未通过，或工作区内容已变化。')
      }
      await this.ports.store.record(scope, {
        type: 'accept',
        taskId,
        attemptId: task.attemptId,
        reportId: task.reportId,
        evidenceIds: observation.evidenceIds,
      })
    })
  }

  async stop(scope: ChildTaskScope): Promise<void> {
    const live = this.#operations.get(scope.sessionId)
    if (live) {
      if (
        live.scope.jobId !== scope.jobId ||
        live.scope.objectiveVersion !== scope.objectiveVersion
      ) {
        throw new Error('子任务已切换，请刷新。')
      }
      live.controller.abort()
      await live.settled.catch(() => undefined)
    }
    await this.#operate(scope, async () => {
      for (const task of await this.#read(scope)) {
        if (task.status === 'ready' || task.status === 'waiting') {
          await this.ports.store.record(scope, { type: 'cancel', taskId: task.id })
        }
      }
    })
  }

  async shutdown(): Promise<void> {
    const operations = [...this.#operations.values()]
    for (const operation of operations) operation.controller.abort()
    await Promise.allSettled(operations.map(({ settled }) => settled))
  }

  reconcile(scope: ChildTaskScope, taskId: string): Promise<void> {
    return this.#operate(scope, async (signal) => {
      await this.#requireCurrent(scope, signal)
      const task = (await this.#read(scope)).find(({ id }) => id === taskId)
      if (task?.status !== 'needs-review') throw new Error('该子任务无需核对。')
      await this.ports.store.record(scope, { type: 'fail', taskId, attemptId: task.attemptId })
    })
  }

  #operate(
    scope: ChildTaskScope,
    operation: (signal: AbortSignal) => Promise<void>,
  ): Promise<void> {
    if (this.busy(scope.sessionId)) return Promise.reject(new Error('该会话已有子任务操作。'))
    const controller = new AbortController()
    const settled = Promise.resolve()
      .then(() => operation(controller.signal))
      .finally(() => {
        this.#operations.delete(scope.sessionId)
      })
    this.#operations.set(scope.sessionId, { scope, controller, settled })
    return settled
  }

  async #read(scope: ChildTaskScope): Promise<ChildTaskRecord[]> {
    const records = await this.ports.store.read(scope)
    if (!records) throw new Error('子任务记录不存在。')
    return records
  }

  async #requireCurrent(scope: ChildTaskScope, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    if (!(await this.ports.current(scope))) throw new Error('父任务或工作区已变化。')
    signal.throwIfAborted()
  }

  async #dispatchReady(scope: ChildTaskScope, signal: AbortSignal): Promise<void> {
    const records = await this.#read(scope)
    if (
      records.some(
        (task) => task.status === 'running' || (task.status === 'needs-review' && !task.report),
      )
    ) {
      throw new Error('请先核对中断的子任务。')
    }
    const dispatched = await Promise.allSettled(
      records
        .filter(({ status }) => status === 'ready')
        .map((task) => this.#dispatchOne(scope, task, signal)),
    )
    const failedWrite = dispatched.find((result) => result.status === 'rejected')
    if (failedWrite?.status === 'rejected') throw failedWrite.reason
  }

  async #dispatchOne(
    scope: ChildTaskScope,
    task: ChildTaskRecord,
    signal: AbortSignal,
  ): Promise<void> {
    const attemptId = randomUUID()
    let grant: ChildTaskGrant | undefined
    let settled = false
    let blocked = false
    let report: ChildTaskReport | undefined
    const settle = async (result?: ChildTaskReport): Promise<void> => {
      if (!grant || settled) return
      const current = await Promise.resolve()
        .then(() => this.ports.current(scope))
        .catch(() => false)
      if (!signal.aborted && current && result) {
        await this.ports.store.record(scope, {
          type: 'report',
          taskId: task.id,
          attemptId,
          reportId: randomUUID(),
          report: result,
        })
      } else {
        const type = grant.access === 'read' ? (signal.aborted ? 'cancel' : 'fail') : 'interrupt'
        await this.ports.store.record(scope, { type, taskId: task.id, attemptId })
      }
      settled = true
    }
    try {
      report = await this.ports.dispatch({
        scope,
        task,
        attemptId,
        signal,
        settle,
        begin: async (actual) => {
          await this.#requireCurrent(scope, signal)
          if (
            (await this.#read(scope)).some(
              (peer) =>
                (peer.status === 'needs-review' && !peer.report) ||
                (actual.access !== 'read' &&
                  peer.status === 'running' &&
                  peer.grant?.access !== 'read'),
            )
          ) {
            blocked = true
            throw new Error('请先核对中断的子任务。')
          }
          await this.ports.store.record(scope, {
            type: 'start',
            taskId: task.id,
            attemptId,
            grant: actual,
          })
          grant = actual
          await this.#requireCurrent(scope, signal)
        },
      })
    } catch {
      // Persist the recovery state before releasing the parent operation.
    }
    if (!grant) {
      if (!signal.aborted && !blocked)
        await this.ports.store.record(scope, { type: 'fail', taskId: task.id })
      return
    }
    await settle(report)
  }
}
