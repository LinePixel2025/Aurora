import { describe, expect, it, vi } from 'vitest'
import { ProcessHandleTable, type ProcessAuthority, type ProcessScope } from './process-service'

const owner: ProcessScope = { sessionId: 'session-1', jobId: 'job-1', workspaceId: 'workspace-1' }

function fixture() {
  let now = 0
  let authority: ProcessAuthority | undefined = { policyGeneration: 1, executionHandle: 'host-1' }
  const readAuthority = vi.fn(() => authority)
  const table = new ProcessHandleTable<{ pid: number }>({
    readAuthority,
    now: () => now,
  })
  return {
    table,
    readAuthority,
    advance: (ms: number) => (now += ms),
    setAuthority: (value: ProcessAuthority | undefined) => (authority = value),
  }
}

describe('ProcessHandleTable', () => {
  it('rejects forged handles and foreign scopes before reaching the process', () => {
    const { table, readAuthority } = fixture()
    const process = { pid: 42 }
    const { handle } = table.open(owner, () => process)
    const read = vi.fn((target: typeof process) => target.pid)
    readAuthority.mockClear()

    expect(() => table.access(owner, String(process.pid), read)).toThrow('E_PROCESS_UNAVAILABLE')
    expect(() => table.access(owner, `${handle}0`, read)).toThrow('E_PROCESS_UNAVAILABLE')
    expect(() => table.access({ ...owner, sessionId: 'session-2' }, handle, read)).toThrow(
      'E_PROCESS_UNAVAILABLE',
    )
    expect(() => table.access({ ...owner, jobId: 'job-2' }, handle, read)).toThrow(
      'E_PROCESS_UNAVAILABLE',
    )
    expect(() => table.access({ ...owner, workspaceId: 'workspace-2' }, handle, read)).toThrow(
      'E_PROCESS_UNAVAILABLE',
    )
    expect(readAuthority).not.toHaveBeenCalled()
    expect(read).not.toHaveBeenCalled()

    expect(table.access(owner, handle, read)).toBe(42)
    expect(read).toHaveBeenCalledTimes(1)
    expect(read).toHaveBeenCalledWith(process, 'starting')
  })

  it.each([
    ['revocation', undefined],
    ['policy generation', { policyGeneration: 2, executionHandle: 'host-1' }],
    ['execution host', { policyGeneration: 1, executionHandle: 'host-2' }],
  ])('invalidates an issued handle after %s changes', (_reason, authority) => {
    const { table, setAuthority } = fixture()
    const process = { pid: 42 }
    const lease = table.open(owner, () => process)
    const operate = vi.fn()

    setAuthority(authority)
    expect(() => table.access(owner, lease.handle, operate)).toThrow('E_PROCESS_UNAVAILABLE')
    setAuthority({ policyGeneration: 1, executionHandle: 'host-1' })
    expect(() => table.access(owner, lease.handle, operate)).toThrow('E_PROCESS_UNAVAILABLE')
    expect(operate).not.toHaveBeenCalled()
    expect(lease.report(process, 'lost')).toBe(true)

    const replacement = table.open(owner, () => ({ pid: 42 }))
    expect(replacement.handle).not.toBe(lease.handle)
    table.access(owner, replacement.handle, operate)
    expect(operate).toHaveBeenCalledTimes(1)
  })

  it('rejects an expired handle and keeps its slot until the host reports cleanup', () => {
    const { table, advance } = fixture()
    const process = { pid: 42 }
    const lease = table.open(owner, () => process)
    const operate = vi.fn()

    advance(599_999)
    expect(() => table.access({ ...owner, jobId: 'job-2' }, lease.handle, operate)).toThrow(
      'E_PROCESS_UNAVAILABLE',
    )
    advance(1)
    expect(() => table.access(owner, lease.handle, operate)).toThrow('E_PROCESS_UNAVAILABLE')
    expect(operate).not.toHaveBeenCalled()

    table.open(owner, () => ({ pid: 43 }))
    expect(() => table.open(owner, operate)).toThrow('E_PROCESS_LIMIT')
    expect(operate).not.toHaveBeenCalled()
    expect(lease.report(process, 'exited')).toBe(true)
    expect(table.open(owner, () => ({ pid: 44 })).handle).not.toBe(lease.handle)
  })

  it('refreshes idle time only when the owner accesses a live handle', () => {
    const { table, advance } = fixture()
    const { handle } = table.open(owner, () => ({ pid: 42 }))
    const read = vi.fn()
    advance(599_999)
    table.access(owner, handle, read)
    advance(599_999)
    table.access(owner, handle, read)
    advance(600_000)
    expect(() => table.access(owner, handle, read)).toThrow('E_PROCESS_UNAVAILABLE')
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('rejects old handles in a replacement table and ignores events from a reused PID', () => {
    const firstTable = fixture().table
    const firstProcess = { pid: 42 }
    const firstLease = firstTable.open(owner, () => firstProcess)
    const table = fixture().table
    const process = { pid: firstProcess.pid }
    const lease = table.open(owner, () => process)
    const operate = vi.fn()

    expect(() => table.access(owner, firstLease.handle, operate)).toThrow('E_PROCESS_UNAVAILABLE')
    expect(lease.report(firstProcess, 'exited')).toBe(false)
    expect(operate).not.toHaveBeenCalled()
    expect(firstLease.report(firstProcess, 'lost')).toBe(true)
    expect(lease.report(process, 'running')).toBe(true)
    table.access(owner, lease.handle, operate)
    expect(operate).toHaveBeenCalledTimes(1)
    expect(operate.mock.calls[0]?.[0]).toBe(process)
    expect(operate.mock.calls[0]?.[1]).toBe('running')
  })

  it('counts slots by session across jobs and rejects new processes at the global limit', () => {
    const { table } = fixture()
    const process = { pid: 42 }
    const lease = table.open(owner, () => process)
    const start = vi.fn(() => ({ pid: 43 }))
    table.open({ ...owner, jobId: 'job-2' }, start)
    expect(() => table.open({ ...owner, jobId: 'job-3' }, start)).toThrow('E_PROCESS_LIMIT')
    for (const sessionId of ['session-2', 'session-3']) {
      table.open({ ...owner, sessionId }, start)
      table.open({ ...owner, sessionId, jobId: 'job-2' }, start)
    }
    const other = { ...owner, sessionId: 'session-4' }
    expect(() => table.open(other, start)).toThrow('E_PROCESS_LIMIT')
    expect(start).toHaveBeenCalledTimes(5)

    expect(lease.report(process, 'stopping')).toBe(true)
    expect(() => table.open(other, start)).toThrow('E_PROCESS_LIMIT')
    expect(lease.report(process, 'exited')).toBe(true)
    expect(lease.report(process, 'exited')).toBe(false)
    table.open(other, start)
    expect(start).toHaveBeenCalledTimes(6)
  })

  it('rejects creation without current authorization and releases a failed reservation', () => {
    const { table, setAuthority } = fixture()
    const start = vi.fn(() => ({ pid: 42 }))
    setAuthority(undefined)
    expect(() => table.open(owner, start)).toThrow('E_PROCESS_UNAVAILABLE')
    expect(start).not.toHaveBeenCalled()

    setAuthority({ policyGeneration: 1, executionHandle: 'host-1' })
    expect(() =>
      table.open(owner, () => {
        throw new Error('fixture startup failed')
      }),
    ).toThrow('fixture startup failed')
    table.open(owner, start)
    table.open(owner, start)
    expect(start).toHaveBeenCalledTimes(2)
  })

  it('reserves the slot before startup and reads the limit again for later requests', () => {
    const limits = { perSession: 1, total: 2, idleMs: 100 }
    const table = new ProcessHandleTable<{ pid: number }>({
      readAuthority: () => ({ policyGeneration: 1, executionHandle: 'host-1' }),
      getLimits: () => limits,
    })
    const start = vi.fn(() => ({ pid: 43 }))
    table.open(owner, () => {
      expect(() => table.open(owner, start)).toThrow('E_PROCESS_LIMIT')
      return { pid: 42 }
    })
    expect(start).not.toHaveBeenCalled()

    limits.perSession = 2
    table.open(owner, start)
    expect(start).toHaveBeenCalledTimes(1)
  })

  it('enforces forward state transitions and bars operations while stopping', () => {
    const { table } = fixture()
    const process = { pid: 42 }
    const lease = table.open(owner, () => process)
    expect(lease.report(process, 'waiting-input')).toBe(false)
    expect(lease.report(process, 'running')).toBe(true)
    expect(lease.report(process, 'waiting-input')).toBe(true)
    expect(table.access(owner, lease.handle, (_target, state) => state)).toBe('waiting-input')
    expect(lease.report(process, 'running')).toBe(true)
    expect(lease.report(process, 'stopping')).toBe(true)
    expect(lease.report(process, 'running')).toBe(false)
    const operate = vi.fn()
    expect(() => table.access(owner, lease.handle, operate)).toThrow('E_PROCESS_UNAVAILABLE')
    expect(operate).not.toHaveBeenCalled()
    expect(lease.report(process, 'failed')).toBe(true)
    expect(lease.report(process, 'lost')).toBe(false)
  })
})
