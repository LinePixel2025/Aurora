import type { UtilityProcess } from 'electron'
import type { RepoMapPort, RepoMapQuery, RepoMapResult } from '@aurora/agent-core'

const INDEX_TIMEOUT_MS = 16_000
const TEXT_TIMEOUT_MS = 4_000
const WORKER_IDLE_MS = 90_000
const MAX_PENDING = 8

export interface RepoMapRequest {
  id: number
  root: string
  query: RepoMapQuery
  textOnly: boolean
}

export interface RepoMapResponse {
  id: number
  result?: RepoMapResult
}

interface RepoMapPortOptions {
  fork: () => UtilityProcess
  enabled: () => boolean
  projectRootOf: (sessionId: string) => string | undefined
  indexTimeoutMs?: number
  textTimeoutMs?: number
}

interface PendingWorker {
  child: UtilityProcess
  requests: Map<number, (result?: RepoMapResult) => void>
  idle?: ReturnType<typeof setTimeout>
}

export function createRepoMapPort(options: RepoMapPortOptions): RepoMapPort & { dispose(): void } {
  let worker: PendingWorker | undefined
  let disposed = false
  let nextId = 0

  function stop(current: PendingWorker, exited = false): void {
    if (worker !== current) return
    worker = undefined
    clearTimeout(current.idle)
    for (const finish of current.requests.values()) finish()
    if (!exited) current.child.kill()
  }

  function getWorker(): PendingWorker {
    if (worker) return worker
    const child = options.fork()
    const current: PendingWorker = { child, requests: new Map() }
    worker = current
    child.once('exit', () => stop(current, true))
    child.on('message', (message: RepoMapResponse) => {
      current.requests.get(message?.id)?.(message.result)
    })
    return current
  }

  async function request(
    root: string,
    query: RepoMapQuery,
    textOnly: boolean,
    signal?: AbortSignal,
  ): Promise<RepoMapResult | undefined> {
    if (disposed || signal?.aborted || (worker?.requests.size ?? 0) >= MAX_PENDING) return undefined
    let current: PendingWorker
    try {
      current = getWorker()
    } catch {
      return undefined
    }
    clearTimeout(current.idle)
    const id = ++nextId
    const timeout = textOnly
      ? (options.textTimeoutMs ?? TEXT_TIMEOUT_MS)
      : (options.indexTimeoutMs ?? INDEX_TIMEOUT_MS)
    return new Promise((resolve) => {
      const timer = setTimeout(() => stop(current), timeout)
      const abort = () => {
        finish()
        if (current.requests.size === 0) stop(current)
      }
      const finish = (result?: RepoMapResult) => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        current.requests.delete(id)
        if (worker === current && current.requests.size === 0) {
          current.idle = setTimeout(() => stop(current), WORKER_IDLE_MS)
          current.idle.unref()
        }
        resolve(result)
      }
      current.requests.set(id, finish)
      signal?.addEventListener('abort', abort, { once: true })
      try {
        current.child.postMessage({ id, root, query, textOnly } satisfies RepoMapRequest)
      } catch {
        stop(current)
      }
    })
  }

  return {
    async query(sessionId, query, signal) {
      const unavailable = (reason: NonNullable<RepoMapResult['reason']>): RepoMapResult => ({
        source: 'unavailable',
        hits: [],
        incomplete: false,
        reason,
      })
      const root = options.enabled() && !disposed ? options.projectRootOf(sessionId) : undefined
      if (!root) return unavailable('no-project')
      const stillBound = () =>
        !disposed &&
        !signal?.aborted &&
        options.enabled() &&
        options.projectRootOf(sessionId) === root
      let result = await request(root, query, false, signal)
      if (!stillBound()) return unavailable('binding-changed')
      result ??= await request(root, query, true, signal)
      if (!stillBound()) return unavailable('binding-changed')
      return result ?? unavailable('worker-unavailable')
    },
    dispose() {
      disposed = true
      if (worker) stop(worker)
    },
  }
}
