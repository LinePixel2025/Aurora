import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'
import type { FileSystemPort, SubagentAccess } from '@aurora/shared'

export interface ChildTaskScope {
  sessionId: string
  jobId: string
  objectiveVersion: number
}

export interface ChildTaskSpec {
  id: string
  workspaceId: string
  dependencies: readonly string[]
  label?: string
  prompt?: string
  agent?: string
}

export interface ChildTaskGrant {
  access: SubagentAccess
  tools: readonly string[]
  model: { providerId: string; model: string }
  modelFallback?: boolean
}

export interface ChildTaskReport {
  version: string
  text: string
}

type ChildTaskProgress =
  | { status: 'waiting' | 'ready' }
  | { status: 'running'; attemptId: string }
  | { status: 'needs-review'; attemptId: string; reportId?: string; report?: ChildTaskReport }
  | {
      status: 'completed'
      attemptId: string
      reportId: string
      report?: ChildTaskReport
      evidenceIds: readonly string[]
    }
  | { status: 'failed' | 'cancelled'; attemptId?: string }

export type ChildTaskRecord = ChildTaskSpec & ChildTaskProgress & { grant?: ChildTaskGrant }

export type ChildTaskEvent = { taskId: string } & (
  | { type: 'start'; attemptId: string; grant?: ChildTaskGrant }
  | { type: 'interrupt'; attemptId: string }
  | { type: 'report'; attemptId: string; reportId: string; report?: ChildTaskReport }
  | { type: 'accept'; attemptId: string; reportId: string; evidenceIds: readonly string[] }
  | { type: 'fail' | 'cancel'; attemptId?: string }
)

interface ChildTaskFile {
  version: 1
  scope: ChildTaskScope
  tasks: ChildTaskSpec[]
  events: ChildTaskEvent[]
}

export interface ChildTaskStore {
  create(scope: ChildTaskScope, tasks: readonly ChildTaskSpec[]): Promise<ChildTaskRecord[]>
  read(scope: ChildTaskScope): Promise<ChildTaskRecord[] | undefined>
  record(scope: ChildTaskScope, event: ChildTaskEvent): Promise<ChildTaskRecord[]>
}

const pendingWrites = new Map<string, Promise<void>>()

function validReference(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && value === value.trim()
}

function uniqueReferences(values: unknown): values is string[] {
  return (
    Array.isArray(values) && values.every(validReference) && new Set(values).size === values.length
  )
}

function specOf({
  id,
  workspaceId,
  dependencies,
  label,
  prompt,
  agent,
}: ChildTaskSpec): ChildTaskSpec {
  return {
    id,
    workspaceId,
    dependencies: [...dependencies],
    ...(label === undefined ? {} : { label }),
    ...(prompt === undefined ? {} : { prompt }),
    ...(agent === undefined ? {} : { agent }),
  }
}

function grantOf(grant: ChildTaskGrant): ChildTaskGrant {
  if (
    !['read', 'write', 'execute'].includes(grant.access) ||
    !uniqueReferences(grant.tools) ||
    !validReference(grant.model?.providerId) ||
    !validReference(grant.model?.model)
  ) {
    throw new Error('Invalid child task grant')
  }
  return {
    access: grant.access,
    tools: [...grant.tools],
    model: { providerId: grant.model.providerId, model: grant.model.model },
    ...(grant.modelFallback === true ? { modelFallback: true } : {}),
  }
}

function reportOf(report: ChildTaskReport): ChildTaskReport {
  if (!validReference(report.version) || typeof report.text !== 'string') {
    throw new Error('Invalid child task report')
  }
  return { version: report.version, text: report.text.slice(0, 20_000) }
}

function validateScope(scope: ChildTaskScope): void {
  if (
    !validReference(scope.sessionId) ||
    !validReference(scope.jobId) ||
    !Number.isSafeInteger(scope.objectiveVersion) ||
    scope.objectiveVersion < 1
  ) {
    throw new Error('Invalid child task scope')
  }
}

function initialGraph(specs: readonly ChildTaskSpec[]): Map<string, ChildTaskRecord> {
  const graph = new Map<string, ChildTaskRecord>()
  const dependants = new Map<string, string[]>()
  const remaining = new Map<string, number>()
  const ready: string[] = []
  if (!Array.isArray(specs) || specs.length === 0) throw new Error('Missing child tasks')
  for (const task of specs) {
    if (
      !task ||
      !validReference(task.id) ||
      !validReference(task.workspaceId) ||
      !uniqueReferences(task.dependencies) ||
      ![task.label, task.prompt, task.agent].every(
        (value) => value === undefined || validReference(value),
      ) ||
      graph.has(task.id)
    ) {
      throw new Error('Invalid or duplicate child task')
    }
    const { id, dependencies } = task
    graph.set(id, { ...specOf(task), status: 'waiting' })
    remaining.set(id, dependencies.length)
    if (dependencies.length === 0) ready.push(id)
    for (const dependency of dependencies) {
      const next = dependants.get(dependency) ?? []
      next.push(id)
      dependants.set(dependency, next)
    }
  }
  for (const dependency of dependants.keys()) {
    if (!graph.has(dependency)) throw new Error('Dependency is outside the child task graph')
  }
  for (const id of ready) {
    for (const dependant of dependants.get(id) ?? []) {
      const count = (remaining.get(dependant) ?? 0) - 1
      remaining.set(dependant, count)
      if (count === 0) ready.push(dependant)
    }
  }
  if (ready.length !== graph.size) throw new Error('Child task dependency cycle')
  return graph
}

function isReady(graph: ReadonlyMap<string, ChildTaskRecord>, task: ChildTaskRecord): boolean {
  return (
    task.status === 'waiting' &&
    task.dependencies.every((id) => graph.get(id)?.status === 'completed')
  )
}

function snapshot(graph: ReadonlyMap<string, ChildTaskRecord>): ChildTaskRecord[] {
  return [...graph.values()].map((task) =>
    isReady(graph, task) ? { ...task, status: 'ready' } : task,
  )
}

function nextProgress(
  task: ChildTaskRecord,
  event: ChildTaskEvent,
  ready: boolean,
  attempts: Set<string>,
): ChildTaskProgress {
  const attemptId = 'attemptId' in task ? task.attemptId : undefined
  if (event.type === 'start') {
    if (!ready || !validReference(event.attemptId) || attempts.has(event.attemptId)) {
      throw new Error('Child task is not ready or the attempt is already in use')
    }
    attempts.add(event.attemptId)
    return { status: 'running', attemptId: event.attemptId }
  }
  if (event.attemptId !== attemptId) throw new Error('Child task attempt does not match')
  switch (event.type) {
    case 'interrupt':
      if (task.status === 'running') return { status: 'needs-review', attemptId: task.attemptId }
      break
    case 'report':
      if (task.status === 'running' && validReference(event.reportId)) {
        return {
          status: 'needs-review',
          attemptId: task.attemptId,
          reportId: event.reportId,
          ...(event.report === undefined ? {} : { report: reportOf(event.report) }),
        }
      }
      break
    case 'accept':
      if (
        task.status === 'needs-review' &&
        validReference(task.reportId) &&
        task.reportId === event.reportId &&
        uniqueReferences(event.evidenceIds) &&
        event.evidenceIds.length > 0
      ) {
        return {
          status: 'completed',
          attemptId: task.attemptId,
          reportId: task.reportId,
          ...(task.report === undefined ? {} : { report: task.report }),
          evidenceIds: [...event.evidenceIds],
        }
      }
      break
    case 'fail':
    case 'cancel':
      if (
        task.status === 'running' ||
        task.status === 'needs-review' ||
        ready ||
        (event.type === 'cancel' && task.status === 'waiting')
      ) {
        return {
          status: event.type === 'fail' ? 'failed' : 'cancelled',
          ...(attemptId === undefined ? {} : { attemptId }),
        }
      }
      break
  }
  throw new Error('Invalid child task transition')
}

function replay(file: ChildTaskFile): ChildTaskRecord[] {
  const graph = initialGraph(file.tasks)
  const attempts = new Set<string>()
  for (const event of file.events) {
    const previous = event && graph.get(event.taskId)
    if (!previous) throw new Error('Event refers to an unknown child task')
    const progress = nextProgress(previous, event, isReady(graph, previous), attempts)
    const grant =
      event.type === 'start' && event.grant !== undefined ? grantOf(event.grant) : previous.grant
    graph.set(previous.id, {
      ...specOf(previous),
      ...progress,
      ...(grant === undefined ? {} : { grant }),
    })
  }
  return snapshot(graph)
}

function projectEvent(event: ChildTaskEvent): ChildTaskEvent {
  const { type, taskId, attemptId } = event
  switch (type) {
    case 'accept':
      return {
        type,
        taskId,
        attemptId: event.attemptId,
        reportId: event.reportId,
        evidenceIds: event.evidenceIds,
      }
    case 'report':
      return {
        type,
        taskId,
        attemptId: event.attemptId,
        reportId: event.reportId,
        ...(event.report === undefined ? {} : { report: reportOf(event.report) }),
      }
    case 'start':
      return {
        type,
        taskId,
        attemptId: event.attemptId,
        ...(event.grant === undefined ? {} : { grant: grantOf(event.grant) }),
      }
    case 'interrupt':
      return { type, taskId, attemptId: event.attemptId }
    case 'cancel':
    case 'fail':
      return { type, taskId, ...(attemptId === undefined ? {} : { attemptId }) }
  }
  throw new Error('Invalid child task event')
}

function serialWrite<T>(path: string, operation: () => Promise<T>): Promise<T> {
  const key = process.platform === 'win32' ? path.toLowerCase() : path
  const running = (pendingWrites.get(key) ?? Promise.resolve()).then(operation)
  const settled = running.then(
    () => undefined,
    () => undefined,
  )
  pendingWrites.set(key, settled)
  return running.finally(() => {
    if (pendingWrites.get(key) === settled) pendingWrites.delete(key)
  })
}

export function createFileChildTaskStore(dir: string, fs: FileSystemPort): ChildTaskStore {
  const root = resolve(dir)
  function pathFor(scope: ChildTaskScope): string {
    validateScope(scope)
    const parent = JSON.stringify([scope.sessionId, scope.jobId])
    return join(root, createHash('sha256').update(parent).digest('hex') + '.json')
  }

  async function readFile(path: string, scope: ChildTaskScope): Promise<ChildTaskFile | undefined> {
    const raw = await fs.readFile(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    if (raw === undefined) return undefined
    const file = JSON.parse(raw) as ChildTaskFile
    if (
      file?.version !== 1 ||
      file.scope?.sessionId !== scope.sessionId ||
      file.scope.jobId !== scope.jobId ||
      file.scope.objectiveVersion !== scope.objectiveVersion ||
      !Array.isArray(file.events)
    ) {
      throw new Error('Child task record does not match the parent and objective version')
    }
    return file
  }

  async function save(path: string, file: ChildTaskFile): Promise<void> {
    await fs.mkdirp(root)
    await fs.writeFileAtomic(path, JSON.stringify(file) + '\n')
  }

  return {
    async create(scope, tasks) {
      const { sessionId, jobId, objectiveVersion } = scope
      scope = { sessionId, jobId, objectiveVersion }
      const path = pathFor(scope)
      const records = snapshot(initialGraph(tasks))
      const file: ChildTaskFile = {
        version: 1,
        scope,
        tasks: records.map(specOf),
        events: [],
      }
      return serialWrite(path, async () => {
        if (await readFile(path, scope)) throw new Error('Child task graph already registered')
        await save(path, file)
        return records
      })
    },
    async read(scope) {
      scope = structuredClone(scope)
      const file = await readFile(pathFor(scope), scope)
      return file === undefined ? undefined : replay(file)
    },
    async record(scope, event) {
      scope = structuredClone(scope)
      const entry = projectEvent(structuredClone(event))
      const path = pathFor(scope)
      return serialWrite(path, async () => {
        const file = await readFile(path, scope)
        if (!file) throw new Error('Child task graph is missing')
        file.events.push(entry)
        const records = replay(file)
        await save(path, file)
        return records
      })
    },
  }
}
