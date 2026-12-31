import { nodeFileSystem } from '@aurora/shared'
import { describe, expect, it } from 'vitest'
import { createSubagentLimiter } from '../tools/subagent-limiter.js'
import { ChildTaskQueue, type ChildTaskQueuePorts } from './childTaskQueue.js'
import { createFileChildTaskStore, type ChildTaskGrant } from './childTasks.js'

const scope = { sessionId: 'parent', jobId: 'job', objectiveVersion: 1 }
const grant: ChildTaskGrant = {
  access: 'read',
  model: { providerId: 'stub', model: 'stub' },
  tools: ['read_file'],
}
const proof = { version: 'content-1', evidenceIds: ['real-test'] }
const report = { version: 'content-1', text: 'finished' }
const task = (id: string, ...dependencies: string[]) => ({ id, workspaceId: 'tree', dependencies })

function fixture(overrides: Partial<ChildTaskQueuePorts> = {}) {
  const files = new Map<string, string>()
  const store = createFileChildTaskStore('child-task-test', {
    ...nodeFileSystem,
    mkdirp: async () => undefined,
    readFile: async (path) => {
      const value = files.get(path)
      if (value === undefined) throw Object.assign(new Error('missing'), { code: 'ENOENT' })
      return value
    },
    writeFileAtomic: async (path, data) => {
      files.set(path, data)
    },
  })
  const queue = new ChildTaskQueue({
    store,
    current: () => true,
    verify: async () => proof,
    dispatch: async ({ begin }) => {
      await begin(grant)
      return report
    },
    ...overrides,
  })
  return { store, queue }
}

function signalOnAbort(signal: AbortSignal): Promise<void> {
  return signal.aborted
    ? Promise.resolve()
    : new Promise((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
}

describe('managed child task scheduler', () => {
  it('leaves waiting dependencies out of the limiter and ignores late completion after cancellation', async () => {
    const limiter = createSubagentLimiter()
    const started = Promise.withResolvers<void>()
    const { store, queue } = fixture({
      dispatch: async ({ begin, signal, task }) => {
        const release = await limiter.acquire(scope.sessionId, { write: true, signal })
        if (!release) return undefined
        try {
          expect(task.id).toBe('first')
          await begin({ ...grant, access: 'execute', tools: ['run_command'] })
          started.resolve()
          await signalOnAbort(signal)
          return report
        } finally {
          release()
        }
      },
    })
    await store.create(scope, [task('first'), task('dependent', 'first')])
    const running = queue.run(scope)
    await started.promise
    expect(limiter.snapshot(scope.sessionId)).toEqual({ active: 1, queued: 0, writeLocked: true })
    await queue.stop(scope)
    await running
    expect(limiter.snapshot(scope.sessionId)).toEqual({ active: 0, queued: 0, writeLocked: false })
    expect(await store.read(scope)).toMatchObject([
      { status: 'needs-review' },
      { status: 'cancelled' },
    ])
    await expect(queue.accept(scope, 'first')).rejects.toThrow()
    await expect(queue.run(scope)).rejects.toThrow('中断')
    await queue.reconcile(scope, 'first')
    expect(await store.read(scope)).toMatchObject([{ status: 'failed' }, { status: 'cancelled' }])
  })

  it('rejects stale goals, mismatched evidence versions and duplicate proof calls', async () => {
    let current = true
    let checked = 0
    let version = 'other-workspace-version'
    const checking = Promise.withResolvers<void>()
    const verified = Promise.withResolvers<void>()
    const { store, queue } = fixture({
      current: () => current,
      verify: async () => {
        checked++
        if (checked === 2) {
          checking.resolve()
          await verified.promise
        }
        return { ...proof, version }
      },
    })
    await store.create(scope, [task('first'), task('dependent', 'first')])
    await queue.run(scope)
    await expect(queue.accept(scope, 'first')).rejects.toThrow('核验未通过')
    const adoption = queue.accept(scope, 'first')
    await checking.promise
    current = false
    version = proof.version
    verified.resolve()
    await expect(adoption).rejects.toThrow('父任务或工作区已变化')
    expect(await store.read(scope)).toMatchObject([
      { status: 'needs-review' },
      { status: 'waiting' },
    ])
    current = true
    await queue.accept(scope, 'first')
    await queue.accept(scope, 'first')
    expect(checked).toBe(3)
    expect(await store.read(scope)).toMatchObject([{ status: 'completed' }, { status: 'ready' }])
  })

  it('recovers persisted starts without dispatching or replaying after restart', async () => {
    let dispatches = 0
    const { store } = fixture()
    const restarted = new ChildTaskQueue({
      store,
      current: () => true,
      verify: async () => proof,
      dispatch: async () => {
        dispatches++
        return report
      },
    })
    await store.create(scope, [task('first'), task('dependent', 'first')])
    await store.record(scope, { type: 'start', taskId: 'first', attemptId: 'old', grant })
    expect(await restarted.recover(scope)).toMatchObject([
      { status: 'needs-review', attemptId: 'old' },
      { status: 'waiting' },
    ])
    await expect(restarted.run(scope)).rejects.toThrow('中断')
    expect(dispatches).toBe(0)
  })

  it('records an uncertain writer under the lock before another writer can start', async () => {
    const limiter = createSubagentLimiter()
    const writers: string[] = []
    const { store, queue } = fixture({
      dispatch: async ({ task, signal, begin, settle }) => {
        const release = await limiter.acquire(scope.sessionId, { write: true, signal })
        if (!release) return undefined
        try {
          await begin({ ...grant, access: 'write', tools: ['write_file'] })
          writers.push(task.id)
          await settle()
          return undefined
        } finally {
          release()
        }
      },
    })
    await store.create(scope, [task('first'), task('second')])
    await queue.run(scope)
    expect(writers).toEqual(['first'])
    expect(await store.read(scope)).toMatchObject([{ status: 'needs-review' }, { status: 'ready' }])
    expect(limiter.snapshot(scope.sessionId)).toEqual({ active: 0, queued: 0, writeLocked: false })
  })

  it('replays 100 seeded schedules with a shared limiter and no lost or duplicate dispatch', async () => {
    const limiter = createSubagentLimiter()
    let seed = 20261229
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return seed / 2 ** 32
    }
    const roots = ['read-a', 'read-b', 'read-c', 'write-a', 'write-b', 'execute']
    let maxParallel = 0
    let maxWriters = 0
    let total = 0
    for (let run = 0; run < 100; run++) {
      const attempt = { ...scope, jobId: `job-${run}` }
      const seen = new Set<string>()
      let writers = 0
      const { store, queue } = fixture({
        dispatch: async ({ task, signal, begin, settle }) => {
          const access =
            task.id === 'execute' ? 'execute' : task.id.startsWith('write') ? 'write' : 'read'
          const mutate = access !== 'read'
          const release = await limiter.acquire(scope.sessionId, { write: mutate, signal })
          if (!release) return undefined
          if (mutate) writers++
          maxWriters = Math.max(maxWriters, writers)
          maxParallel = Math.max(maxParallel, limiter.snapshot(scope.sessionId).active)
          try {
            expect(seen.has(task.id)).toBe(false)
            seen.add(task.id)
            await begin({ ...grant, access })
            await new Promise<void>((resolve) => setTimeout(resolve, Math.floor(random() * 4)))
            await settle(report)
            return undefined
          } finally {
            if (mutate) writers--
            release()
          }
        },
      })
      await store.create(attempt, [...roots.map((id) => task(id)), task('summary', ...roots)])
      await queue.run(attempt)
      expect(seen.size).toBe(6)
      for (const id of roots) await queue.accept(attempt, id)
      await queue.run(attempt)
      await queue.accept(attempt, 'summary')
      expect((await store.read(attempt))?.every(({ status }) => status === 'completed')).toBe(true)
      expect(limiter.snapshot(scope.sessionId)).toEqual({
        active: 0,
        queued: 0,
        writeLocked: false,
      })
      total += seen.size
    }
    expect({ maxParallel, maxWriters, total }).toEqual({
      maxParallel: 3,
      maxWriters: 1,
      total: 700,
    })
  }, 15000)
})
