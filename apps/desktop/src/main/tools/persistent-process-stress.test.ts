import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { writeFileSync } from 'node:fs'
import {
  createWindowsSandboxDriver,
  type WindowsSandboxDriver,
} from '../sandbox/windows-sandbox.js'
import { PersistentProcessService, type ProcessAuthority } from './persistent-process-service.js'

let driver: WindowsSandboxDriver | undefined
let baseDir = ''
afterEach(async () => {
  await driver?.dispose()
  driver = undefined
  if (baseDir && existsSync(baseDir)) {
    rmSync(baseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

describe.skipIf(process.platform !== 'win32')('T06.4 真实持久进程清理压力（20×4 = 80 次）', () => {
  it('撤权 / 取消停止 / 崩溃 / 自然退出各 20 次均在 5 秒内回收，运行目录与 subst 零残留', async () => {
    baseDir = mkdtempSync(join(tmpdir(), 'aurora-p06-stress-'))
    driver = createWindowsSandboxDriver({ baseDir })
    await driver.probe(true)

    const authorities = new Map<string, ProcessAuthority>()
    const service = new PersistentProcessService({
      driver,
      readAuthority: (scope) => authorities.get(scope.sessionId),
      getLimits: () => ({ perSession: 6, total: 6, idleMs: 600_000 }),
    })

    type Kind = 'revoke' | 'cancel-stop' | 'crash' | 'exit'
    const kinds: Kind[] = ['revoke', 'cancel-stop', 'crash', 'exit']
    const tasks = kinds.flatMap((kind) =>
      Array.from({ length: 20 }, (_, i) => ({ kind, index: i, sessionId: `${kind}-${i}` })),
    )

    const results: Array<{
      kind: Kind
      index: number
      ok: boolean
      cleanupMs: number
      finalState: string
    }> = []

    const runOne = async (t: { kind: Kind; index: number; sessionId: string }): Promise<void> => {
      authorities.set(t.sessionId, { policyGeneration: 1, executionHandle: 'host-stress' })
      const scope = { sessionId: t.sessionId, jobId: 'job', workspaceId: 'ws' }
      const script =
        t.kind === 'crash'
          ? 'setTimeout(()=>process.exit(9),150);setInterval(()=>{},1000);'
          : t.kind === 'exit'
            ? 'setTimeout(()=>process.exit(0),200);setInterval(()=>{},1000);'
            : 'setInterval(()=>{},1000);'
      const started = await service.start({ scope, script })
      const handle = 'handle' in started && typeof started.handle === 'string' ? started.handle : ''
      if (handle === '') {
        results.push({
          kind: t.kind,
          index: t.index,
          ok: false,
          cleanupMs: 0,
          finalState: 'no-handle',
        })
        return
      }
      const t0 = Date.now()
      if (t.kind === 'revoke') {
        authorities.delete(t.sessionId)
        await service.reconcile()
      } else if (t.kind === 'cancel-stop') {
        await service.stop(scope, handle)
      }
      // 轮询直到句柄进入终态（自然崩溃 / 退出由 exit 事件推进）
      let finalState = ''
      while (Date.now() - t0 < 5000) {
        const rec = service.listForSession(t.sessionId).find((r) => r.handle === handle)
        if (rec && ['stopped', 'exited', 'failed', 'lost'].includes(rec.state)) {
          finalState = rec.state
          break
        }
        await new Promise((r) => setTimeout(r, 25))
      }
      const cleanupMs = Date.now() - t0
      const ok =
        finalState !== '' &&
        (t.kind === 'exit'
          ? finalState === 'exited'
          : t.kind === 'crash'
            ? finalState === 'failed'
            : finalState === 'stopped')
      results.push({
        kind: t.kind,
        index: t.index,
        ok,
        cleanupMs,
        finalState: finalState || 'timeout',
      })
    }

    for (let i = 0; i < tasks.length; i += 6) {
      await Promise.all(tasks.slice(i, i + 6).map(runOne))
    }
    expect(service.activeCount).toBe(0)
    await service.dispose()

    const runsDir = join(baseDir, 'runs')
    const leftoverRoots = existsSync(runsDir) ? readdirSync(runsDir) : []
    const substOut = execFileSync('subst', { encoding: 'utf8' })
      .split(/\r?\n/)
      .filter((l) => l.toLowerCase().includes(baseDir.toLowerCase()))

    const outPath = process.env['AURORA_PROCESS_STRESS_OUT']
    if (outPath) {
      writeFileSync(
        outPath,
        JSON.stringify(
          {
            checkedAt: Date.now(),
            total: results.length,
            passed: results.filter((r) => r.ok).length,
            maxCleanupMs: Math.max(...results.map((r) => r.cleanupMs)),
            leftoverRunRoots: leftoverRoots,
            leftoverSubst: substOut,
            results,
          },
          null,
          2,
        ) + '\n',
        'utf8',
      )
    }

    expect(leftoverRoots).toEqual([])
    expect(substOut).toEqual([])
    expect(results.filter((r) => !r.ok)).toEqual([])
    expect(Math.max(...results.map((r) => r.cleanupMs))).toBeLessThan(5000)
  }, 300_000)
})
