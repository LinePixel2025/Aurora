import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PersistentProcessService, type ProcessScope } from './persistent-process-service.js'
import { TerminalService } from '../terminal-service.js'
import type { SandboxProcessExit } from '../sandbox/windows-sandbox.js'

const fakePtys: Array<{
  write: ReturnType<typeof vi.fn>
  kill: ReturnType<typeof vi.fn>
}> = []
const cleanupDirs: string[] = []

afterEach(() => {
  fakePtys.length = 0
  for (const d of cleanupDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true })
  }
})

vi.mock('electron', () => ({
  webContents: {
    fromId: (id: number) =>
      id === 1 ? { isDestroyed: () => false, send: vi.fn(), once: vi.fn() } : undefined,
  },
}))

vi.mock('@lydell/node-pty', () => ({
  spawn: () => {
    const p = { write: vi.fn(), kill: vi.fn(), resize: vi.fn(), onData: vi.fn(), onExit: vi.fn() }
    fakePtys.push(p)
    return p
  },
}))

describe('T06.4 Agent 持久进程清理不影响用户手动 PTY 终端', () => {
  it('撤权 reconcile 与服务 dispose 后手动终端仍存活且可输入', async () => {
    let authority: { policyGeneration: number; executionHandle: string } | undefined = {
      policyGeneration: 1,
      executionHandle: 'exec-a',
    }
    const fakeChild = {
      id: 'fake-child',
      pid: 1234,
      rootDir: '',
      exit: new Promise<SandboxProcessExit>(() => undefined),
      stop: vi.fn(async () => ({ code: 1, active: 0, pid: 1234, timedOut: false, durationMs: 1 })),
      write: vi.fn(async () => 1),
      closeStdin: vi.fn(async () => undefined),
    }
    const logger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      child: vi.fn(),
    }
    const manual = new TerminalService({
      logger: logger as never,
      rootOf: () => undefined,
      shellOf: () => 'powershell',
    })
    const created = manual.create(1, 'session-manual')
    const manualPty = fakePtys[0]!
    expect(manualPty.kill).not.toHaveBeenCalled()

    const scope: ProcessScope = { sessionId: 'session-manual', jobId: 'j', workspaceId: 'w' }
    const service = new PersistentProcessService({
      driver: {
        ensureAvailable: async () => true,
        createRunRoot: () => {
          const dir = mkdtempSync(join(tmpdir(), 'aurora-manual-'))
          cleanupDirs.push(dir)
          mkdirSync(join(dir, 'work'), { recursive: true })
          return dir
        },
        removeRunRoot: () => undefined,
        queryProcess: async () => ({
          found: true,
          running: true,
          code: 0,
          active: 1,
          stdinBytes: 0,
        }),
        spawnProcess: async () => fakeChild,
      },
      readAuthority: () => authority,
    })
    const started = await service.start({ scope, script: 'x' })
    if (!('handle' in started) || typeof started.handle !== 'string') {
      throw new Error('start failed')
    }

    authority = undefined
    await service.reconcile()
    expect(service.activeCount).toBe(0)
    expect(manualPty.kill).not.toHaveBeenCalled()
    manual.input(created.terminalId, 'Get-Date\r')
    expect(manualPty.write).toHaveBeenCalledWith('Get-Date\r')

    await service.dispose()
    expect(manualPty.kill).not.toHaveBeenCalled()
    manual.dispose()
    expect(manualPty.kill).toHaveBeenCalledTimes(1)
  })
})
