import { randomUUID } from 'node:crypto'

export interface ProcessScope {
  readonly sessionId: string
  readonly jobId: string
  readonly workspaceId: string
}

export interface ProcessAuthority {
  readonly policyGeneration: number
  readonly executionHandle: string
}

type ActiveState = 'starting' | 'running' | 'waiting-input' | 'stopping'
type ProcessState = ActiveState | 'exited' | 'failed' | 'lost'

const transitions: Record<ActiveState, readonly ActiveState[]> = {
  starting: ['running', 'stopping'],
  running: ['waiting-input', 'stopping'],
  'waiting-input': ['running', 'stopping'],
  stopping: [],
}

const defaultLimits = { perSession: 2, total: 6, idleMs: 10 * 60_000 }

interface HandleTableOptions {
  readAuthority(scope: ProcessScope): ProcessAuthority | undefined
  now?: () => number
  getLimits?: () => typeof defaultLimits
}

interface ProcessRegistration<T extends object> {
  readonly handle: string
  report(source: T, state: ProcessState): boolean
}

interface Entry<T extends object> {
  scope: ProcessScope
  authority: ProcessAuthority
  lastAccess: number
  state: ActiveState
  revoked: boolean
  process?: T
}

/** In-memory ownership and state for the execution host. No OS process operations. */
export class ProcessHandleTable<T extends object> {
  private readonly entries = new Map<string, Entry<T>>()

  constructor(private readonly options: HandleTableOptions) {}

  open(scope: ProcessScope, start: () => T): ProcessRegistration<T> {
    const owner = { ...scope }
    const authority = this.options.readAuthority(owner)
    if (authority === undefined) throw new Error('E_PROCESS_UNAVAILABLE')

    const limits = this.options.getLimits?.() ?? defaultLimits
    const sessionCount = Array.from(this.entries.values()).filter(
      (entry) => entry.scope.sessionId === owner.sessionId,
    ).length
    if (!(this.entries.size < limits.total && sessionCount < limits.perSession)) {
      throw new Error('E_PROCESS_LIMIT')
    }

    const handle = randomUUID()
    const entry: Entry<T> = {
      scope: owner,
      authority: { ...authority },
      state: 'starting',
      lastAccess: this.now(),
      revoked: false,
    }
    this.entries.set(handle, entry)
    try {
      entry.process = start()
    } catch (error) {
      this.entries.delete(handle)
      throw error
    }

    return {
      handle,
      report: (source, state) => {
        if (entry.process !== source) return false
        if (state === 'exited' || state === 'failed' || state === 'lost') {
          // Terminal reports come from the owner, even after user access is revoked.
          delete entry.process
          this.entries.delete(handle)
          return true
        }
        if (!transitions[entry.state].includes(state)) return false
        entry.state = state
        return true
      },
    }
  }

  /** The trusted caller must submit the operation synchronously after this check. */
  access<Result>(
    scope: ProcessScope,
    handle: string,
    operate: (process: T, state: ActiveState) => Result,
  ): Result {
    const entry = this.entries.get(handle)
    if (
      entry === undefined ||
      entry.revoked ||
      scope.sessionId !== entry.scope.sessionId ||
      scope.jobId !== entry.scope.jobId ||
      scope.workspaceId !== entry.scope.workspaceId
    ) {
      throw new Error('E_PROCESS_UNAVAILABLE')
    }

    const now = this.now()
    const limits = this.options.getLimits?.() ?? defaultLimits
    const authority = this.options.readAuthority(entry.scope)
    if (
      !(now - entry.lastAccess < limits.idleMs) ||
      authority === undefined ||
      authority.policyGeneration !== entry.authority.policyGeneration ||
      authority.executionHandle !== entry.authority.executionHandle
    ) {
      entry.revoked = true
      throw new Error('E_PROCESS_UNAVAILABLE')
    }
    if (entry.process === undefined || entry.state === 'stopping') {
      throw new Error('E_PROCESS_UNAVAILABLE')
    }
    entry.lastAccess = now
    return operate(entry.process, entry.state)
  }

  private now(): number {
    return this.options.now?.() ?? performance.now()
  }
}

// 向后兼容：T06.2 既有调用方仍从 `./process-service.js` 引入 PersistentProcessService。
export {
  PersistentProcessService,
  type PersistentStartRequest,
  type PersistentStartResult,
  type PersistentProcessServiceOptions,
} from './persistent-process-service.js'
