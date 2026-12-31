import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { nodeFileSystem } from '@aurora/shared'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createFileChildTaskStore, type ChildTaskEvent } from './childTasks.js'

const scope = { sessionId: 'main', jobId: 'job-1', objectiveVersion: 1 }
const task = (id: string, ...dependencies: string[]) => ({
  id,
  workspaceId: 'worktree',
  dependencies,
})
const start = (taskId: string, attemptId: string): ChildTaskEvent => ({
  type: 'start',
  taskId,
  attemptId,
})

describe('child task persistence', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'aurora-child-tasks-'))
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('rejects cycles, duplicate IDs, duplicate edges and cross-job dependencies before writing', async () => {
    const store = createFileChildTaskStore(dir, nodeFileSystem)
    await store.create({ ...scope, jobId: 'job-2' }, [task('outside')])
    const before = await readdir(dir)
    for (const invalid of [
      [task('a', 'b'), task('b', 'a')],
      [task('a', 'a')],
      [task('a'), task('a')],
      [task('a'), task('b', 'a', 'a')],
      [task('a', 'outside')],
    ]) {
      await expect(store.create(scope, invalid)).rejects.toThrow()
      expect(await store.read(scope)).toBeUndefined()
      expect(await readdir(dir)).toEqual(before)
    }
  })

  it('unlocks work only after the parent accepts the matching report with evidence', async () => {
    const store = createFileChildTaskStore(dir, nodeFileSystem)
    const tasks = [task('summary', 'a', 'b'), task('a'), task('b')]
    expect((await store.create(scope, tasks)).map(({ status }) => status)).toEqual([
      'waiting',
      'ready',
      'ready',
    ])
    await expect(store.record(scope, start('summary', 'attempt-0'))).rejects.toThrow()
    await store.record(scope, start('a', 'attempt-a'))
    await expect(store.record(scope, start('b', 'attempt-a'))).rejects.toThrow()
    await store.record(scope, start('b', 'attempt-b'))
    for (const taskId of ['a', 'b']) {
      const attemptId = 'attempt-' + taskId
      const reportId = 'report-' + taskId
      await store.record(scope, { type: 'report', taskId, attemptId, reportId })
      expect((await store.read(scope))?.[0]?.status).toBe('waiting')
      const acceptance = {
        type: 'accept' as const,
        taskId,
        attemptId,
        reportId,
        evidenceIds: ['external-test'],
      }
      await expect(store.record(scope, { ...acceptance, evidenceIds: [] })).rejects.toThrow()
      await expect(
        store.record(scope, { ...acceptance, reportId: 'older-report' }),
      ).rejects.toThrow()
      await store.record(scope, acceptance)
    }
    const reopened = createFileChildTaskStore(dir, nodeFileSystem)
    expect(await reopened.read(scope)).toEqual([
      { ...tasks[0], status: 'ready' },
      {
        ...tasks[1],
        status: 'completed',
        attemptId: 'attempt-a',
        reportId: 'report-a',
        evidenceIds: ['external-test'],
      },
      {
        ...tasks[2],
        status: 'completed',
        attemptId: 'attempt-b',
        reportId: 'report-b',
        evidenceIds: ['external-test'],
      },
    ])
    await expect(reopened.read({ ...scope, objectiveVersion: 2 })).rejects.toThrow()
    await expect(reopened.create({ ...scope, objectiveVersion: 2 }, tasks)).rejects.toThrow()
  })

  it('keeps interrupted and cancelled work closed to late results after reopening', async () => {
    const store = createFileChildTaskStore(dir, nodeFileSystem)
    await store.create(scope, [task('a'), task('dependent', 'a'), task('independent')])
    await store.record(scope, start('a', 'attempt-a'))
    await store.record(scope, { type: 'interrupt', taskId: 'a', attemptId: 'attempt-a' })
    const reopened = createFileChildTaskStore(dir, nodeFileSystem)
    expect((await reopened.read(scope))?.map(({ status }) => status)).toEqual([
      'needs-review',
      'waiting',
      'ready',
    ])
    await expect(reopened.record(scope, start('a', 'attempt-a2'))).rejects.toThrow()
    await expect(reopened.record(scope, { type: 'cancel', taskId: 'a' })).rejects.toThrow()
    await reopened.record(scope, { type: 'cancel', taskId: 'a', attemptId: 'attempt-a' })
    await expect(
      reopened.record(scope, {
        type: 'report',
        taskId: 'a',
        attemptId: 'attempt-a',
        reportId: 'late',
      }),
    ).rejects.toThrow()
    expect((await reopened.read(scope))?.map(({ status }) => status)).toEqual([
      'cancelled',
      'waiting',
      'ready',
    ])
  })

  it('commits one concurrent dispatch and preserves the previous state after a write failure', async () => {
    const store = createFileChildTaskStore(dir, nodeFileSystem)
    const peer = createFileChildTaskStore(dir, nodeFileSystem)
    await store.create(scope, [task('a')])
    const results = await Promise.allSettled([
      store.record(scope, start('a', 'first')),
      peer.record(scope, start('a', 'second')),
    ])
    expect(results.map(({ status }) => status)).toEqual(['fulfilled', 'rejected'])
    const failure = createFileChildTaskStore(dir, {
      ...nodeFileSystem,
      writeFileAtomic: async () => {
        throw new Error('disk offline')
      },
    })
    const report = {
      type: 'report' as const,
      taskId: 'a',
      attemptId: 'first',
      reportId: 'report-a',
    }
    await expect(failure.record(scope, report)).rejects.toThrow('disk offline')
    expect((await peer.read(scope))?.[0]?.status).toBe('running')
    await peer.record(scope, report)
    expect((await store.read(scope))?.[0]?.status).toBe('needs-review')
  })

  it('rejects corrupted event order and preserves the disk record', async () => {
    const store = createFileChildTaskStore(dir, nodeFileSystem)
    await store.create(scope, [task('a')])
    const [file] = await readdir(dir)
    if (!file) throw new Error('missing task record')
    const path = join(dir, file)
    const value = JSON.parse(await readFile(path, 'utf8'))
    value.events.push({
      type: 'report',
      taskId: 'a',
      reportId: 'report-a',
      attemptId: 'never-started',
    })
    const broken = JSON.stringify(value)
    await writeFile(path, broken)
    await expect(store.read(scope)).rejects.toThrow()
    await expect(store.record(scope, start('a', 'first'))).rejects.toThrow()
    expect(await readFile(path, 'utf8')).toBe(broken)
  })
})
