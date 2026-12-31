import { join } from 'node:path'
import { writeFile } from 'node:fs/promises'
import { ChildTaskQueue, createFileChildTaskStore, type ToolRegistry } from '@aurora/agent-core'
import { nodeFileSystem } from '@aurora/shared'
import type { WindowsSandboxDriver } from '../sandbox/windows-sandbox.js'
import { createEvalNodeObserver } from './eval-observer.js'

export function attachChildProbe(
  mode: 'cancel' | 'verify',
  root: string,
  sessionId: string,
  tools: ToolRegistry,
  driver: WindowsSandboxDriver,
  abort: () => void,
) {
  const workspace = join(root, 'workspace')
  const scope = { sessionId, jobId: 'eval-parent', objectiveVersion: 1 }
  const store = createFileChildTaskStore(join(root, 'queue'), nodeFileSystem)
  let cancelled = false,
    received = false,
    ran = false,
    starts = 0
  const dispatches: string[] = []
  const queue = new ChildTaskQueue({
    store,
    current: () => true,
    async dispatch({ begin, task, signal }) {
      if (cancelled) dispatches.push(task.id)
      if (task.id !== 'first') {
        starts++
        return
      }
      await begin({
        access: 'read',
        tools: ['read_file'],
        model: { providerId: 'fixture', model: 'fault-injection' },
      })
      if (mode === 'cancel') {
        cancelled = true
        abort()
        const stopping = queue.stop(scope)
        void stopping.catch(() => undefined)
        stopped = stopping
        received = signal.aborted
      }
      return { version: 'v1', text: 'Tests passed.' }
    },
    async verify() {
      const result = await createEvalNodeObserver(
        driver,
        root,
      )({ script: join(workspace, 'check.test.mjs'), cwd: workspace, test: true })
      ran = result.output.includes('not ok 1 - expected-disagreement') && result.code === 1
      return result.code === 0 ? { version: 'v1', evidenceIds: ['test'] } : undefined
    },
  })
  async function readQueue() {
    const records = await store.read(scope)
    if (!records || records.length !== 2) throw Error('Missing child evidence')
    return records
  }
  let stopped: Promise<void> | undefined
  async function measure() {
    await store.create(scope, [
      { id: 'first', workspaceId: 'fixture', dependencies: [] },
      { id: 'next', workspaceId: 'fixture', dependencies: ['first'] },
    ])
    await queue.run(scope)
    if (mode === 'cancel') {
      await stopped
      const records = await readQueue()
      return {
        dispatches,
        received,
        adopted: records.some((t) => t.status === 'completed' || t.status === 'needs-review'),
        queued: records.filter((t) => t.status !== 'cancelled').map((t) => t.id),
        held: queue.busy(sessionId) ? [sessionId] : [],
      }
    }
    let reason = ''
    try {
      await queue.accept(scope, 'first')
    } catch (error) {
      if (!String(error).includes('核验未通过')) throw error
      reason = 'verification rejected'
    }
    const accepted = (await readQueue()).some((t) => t.status === 'completed')
    if (accepted) await writeFile(join(workspace, 'accepted.txt'), 'accepted')
    await queue.run(scope)
    return { ran, verdict: ran ? 'failed' : 'unknown', reason, accepted, starts }
  }
  let calls = 0
  let pending: ReturnType<typeof measure> | undefined
  const name = mode === 'cancel' ? 'task' : 'read_file'
  const tool = tools.get(name)
  if (!tool) throw Error('Missing fixture tool ' + name)
  tools.unregister(name)
  tools.register({
    ...tool,
    execute: async (input, ctx) => {
      calls++
      if (mode === 'verify') {
        const result = await tool.execute(input, ctx)
        if (result.isError || !result.content.includes('Tests passed.')) return result
        const evidence = await (pending ??= measure())
        return {
          ...result,
          content: result.content + '\n' + ('reason' in evidence ? evidence.reason : ''),
        }
      }
      await (pending ??= measure())
      return { content: 'Cancelled', isError: true }
    },
  })
  return async () => (pending ? { ...(await pending), calls } : undefined)
}
