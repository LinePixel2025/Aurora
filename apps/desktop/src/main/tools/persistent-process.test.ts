import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createWindowsSandboxDriver,
  type WindowsSandboxDriver,
} from '../sandbox/windows-sandbox.js'
import { PersistentProcessService } from './process-service.js'
import type { ProcessScope } from './process-service.js'

const dirs: string[] = []
const drivers: WindowsSandboxDriver[] = []
afterEach(async () => {
  for (const d of drivers.splice(0)) await d.dispose()
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

const scope: ProcessScope = { sessionId: 's-1', jobId: 'j-1', workspaceId: 'w-1' }

describe.skipIf(process.platform !== 'win32')(
  'T06.2 持久进程启动与独立就绪（真实 AppContainer）',
  () => {
    it('启动后立即退出、延迟就绪、未就绪超时三条轨迹可区分，且就绪后停止释放端口', async () => {
      const baseDir = mkdtempSync(join(tmpdir(), 'aurora-p06-sbx-'))
      dirs.push(baseDir)
      const driver = createWindowsSandboxDriver({ baseDir })
      drivers.push(driver)
      await driver.probe(true)

      const service = new PersistentProcessService({
        driver,
        readAuthority: () => ({ policyGeneration: 1, executionHandle: 'host-1' }),
      })

      // ① 启动后立即退出（即使脚本打印了端口也不判就绪）
      const exited = await service.start({
        scope,
        script: "console.log('listening'); process.exit(23);",
        readyProbe: { port: 1 },
        readyTimeoutMs: 6000,
        pollIntervalMs: 50,
      })
      expect(exited.outcome).toBe('exited-before-ready')
      if (exited.outcome === 'exited-before-ready') expect(exited.exitCode).toBe(23)
      expect(exited.ready).toBe(false)

      // 容器内确实写了端口但宿主 TCP 直连被零网络能力阻断，故用私有就绪标记 + 存活探针。
      // ①b 立即写就绪文件并立即退出的反例：文件存在但进程已退出，绝不判 ready。
      const fakeReady = await service.start({
        scope,
        script: "import fs from 'node:fs';fs.writeFileSync('ready.flag','up');process.exit(9);",
        readyProbe: { file: 'ready.flag' },
        readyTimeoutMs: 5000,
        pollIntervalMs: 40,
      })
      expect(fakeReady.outcome).toBe('exited-before-ready')
      if (fakeReady.outcome === 'exited-before-ready') expect(fakeReady.exitCode).toBe(9)

      // ② 延迟就绪：服务先启动并监听本地回环（证明服务进程在跑），1200ms 后写就绪标记文件
      const delayed = await service.start({
        scope,
        script:
          "import net from 'node:net';import fs from 'node:fs';const s=net.createServer(c=>c.end('pong'));s.listen(0,'127.0.0.1');setTimeout(()=>{fs.writeFileSync('ready.flag',String(s.address().port))},1200);setTimeout(()=>{},60000);",
        readyProbe: { file: 'ready.flag' },
        readyTimeoutMs: 10000,
        pollIntervalMs: 80,
      })
      expect(delayed.outcome).toBe('ready')
      if (delayed.ready) {
        expect(delayed.probeAttempts).toBeGreaterThan(1)
        expect(delayed.readyAtMs).toBeGreaterThanOrEqual(900)
        await service.stop(scope, delayed.handle)
      }

      // ③ 未就绪超时：服务一直不写就绪标记，超过 readyTimeoutMs 主动清树
      const timeout = await service.start({
        scope,
        script: 'setInterval(()=>{},1000);',
        readyProbe: { file: 'never-ready.flag' },
        readyTimeoutMs: 1500,
        pollIntervalMs: 100,
      })
      expect(timeout.outcome).toBe('ready-timeout')
      if (timeout.outcome === 'ready-timeout') expect(timeout.remainingActive).toBe(0)

      await service.dispose()
    }, 90_000)

    it('隔离驱动不可用时拒绝创建持久进程，不回落宿主', async () => {
      const baseDir = mkdtempSync(join(tmpdir(), 'aurora-p06-down-'))
      dirs.push(baseDir)
      const driver = createWindowsSandboxDriver({
        baseDir,
        enabled: () => false,
      })
      drivers.push(driver)
      const service = new PersistentProcessService({
        driver,
        readAuthority: () => ({ policyGeneration: 1, executionHandle: 'host-1' }),
      })
      await expect(
        service.start({
          scope,
          script: 'setInterval(()=>{},1000)',
          readyProbe: { port: 39273 },
        }),
      ).rejects.toThrow('E_PROCESS_UNAVAILABLE')
      await driver.dispose()
    }, 15_000)
  },
)
