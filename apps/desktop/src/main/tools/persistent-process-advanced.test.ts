import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SandboxProcessExit, SandboxSpawnOptions } from '../sandbox/windows-sandbox.js'
import {
  createWindowsSandboxDriver,
  type WindowsSandboxDriver,
} from '../sandbox/windows-sandbox.js'
import {
  PersistentProcessService,
  type ProcessScope,
  type PersistentStartResult,
} from './persistent-process-service.js'

function requireHandle(result: PersistentStartResult): string {
  if (!('handle' in result) || typeof result.handle !== 'string') {
    throw new Error('missing handle')
  }
  return result.handle
}

const scope: ProcessScope = { sessionId: 's-a', jobId: 'j-1', workspaceId: 'w-1' }
const roots: string[] = []
const realDrivers: WindowsSandboxDriver[] = []

afterEach(async () => {
  for (const d of realDrivers.splice(0)) await d.dispose()
  for (const r of roots.splice(0)) {
    rmSync(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

function deferred<T>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((r) => (resolve = r))
  return { promise, resolve }
}

interface FakeChild {
  id: string
  pid: number
  rootDir: string
  exit: Promise<SandboxProcessExit>
  exitSettled: boolean
  stop: ReturnType<typeof vi.fn>
  write: ReturnType<typeof vi.fn>
  closeStdin: ReturnType<typeof vi.fn>
  finish(code: number): void
  emit(data: string): void
}

function fakeDriverHarness() {
  const children: FakeChild[] = []
  let available = true
  let nextPid = 50000
  let rootSeq = 0
  const base = mkdtempSync(join(tmpdir(), 'aurora-fake-p06-'))
  roots.push(base)
  const driver = {
    ensureAvailable: vi.fn(async () => available),
    createRunRoot: vi.fn(() => {
      const dir = join(base, 'runs', `r${++rootSeq}`)
      mkdirSync(join(dir, 'work'), { recursive: true })
      mkdirSync(join(dir, 'scratch'), { recursive: true })
      return dir
    }),
    removeRunRoot: vi.fn(),
    queryProcess: vi.fn(async (id: string) => {
      const found = children.find((c) => c.id === id)
      return {
        found: found !== undefined,
        running: found !== undefined && !found.exitSettled,
        code: 0,
        active: found !== undefined && !found.exitSettled ? 1 : 0,
        stdinBytes: 0,
      }
    }),
    spawnProcess: vi.fn(async (opts: SandboxSpawnOptions) => {
      const d = deferred<SandboxProcessExit>()
      let settled = false
      const c: FakeChild = {
        id: `child-${nextPid}`,
        pid: nextPid++,
        rootDir: opts.rootDir,
        exit: d.promise,
        exitSettled: false,
        stop: vi.fn(async () => {
          if (!settled) {
            settled = true
            c.exitSettled = true
            d.resolve({ code: 1, active: 0, pid: c.pid, timedOut: false, durationMs: 2 })
          }
          return d.promise
        }),
        write: vi.fn(async (data: string | Uint8Array) =>
          typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength,
        ),
        closeStdin: vi.fn(async () => undefined),
        finish(code: number) {
          if (settled) return
          settled = true
          c.exitSettled = true
          d.resolve({ code, active: 0, pid: c.pid, timedOut: false, durationMs: 1 })
        },
        emit(data: string) {
          opts.onStdout?.(Buffer.from(data, 'utf8'))
        },
      }
      children.push(c)
      return c
    }),
  }
  return {
    driver,
    children,
    setAvailable: (v: boolean) => (available = v),
  }
}

describe('T06.3 / T06.4 / T06.5 服务层正反与撤销测试（假进程端口）', () => {
  it('T06.4 取消与自然退出并发到达只停一次树、只释放一次句柄', async () => {
    const fake = fakeDriverHarness()
    const service = new PersistentProcessService({
      driver: fake.driver,
      readAuthority: () => ({ policyGeneration: 1, executionHandle: 'h-1' }),
    })
    const s = await service.start({ scope, script: 'setInterval(()=>{},1000)' })
    const sHandle = requireHandle(s)
    const child = fake.children[0]!
    const p1 = service.stop(scope, sHandle)
    const p2 = service.stop(scope, sHandle)
    child.finish(0)
    await Promise.all([p1, p2])
    expect(child.stop).toHaveBeenCalledTimes(1)
    expect(service.activeCount).toBe(0)
    await service.stop(scope, sHandle)
    expect(child.stop).toHaveBeenCalledTimes(1)
  })

  it('T06.4 撤权 / 策略代次变化与空闲过期会主动停树并拒绝后续输入', async () => {
    const fake = fakeDriverHarness()
    let authority: { policyGeneration: number; executionHandle: string } | undefined = {
      policyGeneration: 1,
      executionHandle: 'h-1',
    }
    let clock = 0
    const service = new PersistentProcessService({
      driver: fake.driver,
      readAuthority: () => authority,
      now: () => clock,
      getLimits: () => ({ perSession: 2, total: 6, idleMs: 500 }),
    })
    const r1 = await service.start({ scope, script: 'a' })
    const h1 = requireHandle(r1)
    const c1 = fake.children[0]!
    authority = { policyGeneration: 2, executionHandle: 'h-1' }
    await service.reconcile()
    expect(c1.stop).toHaveBeenCalledTimes(1)
    expect(service.activeCount).toBe(0)
    await expect(service.writeInput(scope, h1, 'x', { confirmed: true })).rejects.toThrow(
      'E_PROCESS_UNAVAILABLE',
    )
    expect(c1.write).not.toHaveBeenCalled()

    const r2 = await service.start({ scope, script: 'b' })
    requireHandle(r2)
    const c2 = fake.children[1]!
    clock = 501
    await service.reconcile()
    expect(c2.stop).toHaveBeenCalledTimes(1)
    expect(service.activeCount).toBe(0)
  })

  it('T06.5 两轮批准写入串行到达；拒绝 / 策略拒绝 / 取消均写 0 字节并释放句柄', async () => {
    const fake = fakeDriverHarness()
    let policyAllow = true
    const service = new PersistentProcessService({
      driver: fake.driver,
      readAuthority: () => ({ policyGeneration: 1, executionHandle: 'h-1' }),
      authorizeInput: () => policyAllow,
    })
    const r = await service.start({ scope, script: 'interactive' })
    const h = requireHandle(r)
    const c = fake.children[0]!
    await service.writeInput(scope, h, 'one\n', { confirmed: true })
    await service.writeInput(scope, h, 'two\n', { confirmed: true })
    expect(c.write).toHaveBeenCalledTimes(2)

    const rej = await service.writeInput(scope, h, 'rejected', { confirmed: false })
    expect(rej.bytesWritten).toBe(0)
    expect(c.write).toHaveBeenCalledTimes(2)
    expect(c.stop).toHaveBeenCalledTimes(1)
    expect(service.activeCount).toBe(0)

    const r2 = await service.start({ scope, script: 'interactive' })
    const h2 = requireHandle(r2)
    policyAllow = false
    const res2 = await service.writeInput(scope, h2, 'policy-deny', { confirmed: true })
    expect(res2).toEqual({ written: false, bytesWritten: 0, refused: 'approval-denied' })
    expect(fake.children[1]!.write).not.toHaveBeenCalled()
    expect(service.activeCount).toBe(0)

    const r3 = await service.start({ scope, script: 'interactive' })
    const h3 = requireHandle(r3)
    const ac = new AbortController()
    ac.abort()
    const res3 = await service.writeInput(scope, h3, 'aborted', {
      confirmed: true,
      signal: ac.signal,
    })
    expect(res3).toEqual({ written: false, bytesWritten: 0, refused: 'cancelled' })
    expect(fake.children[2]!.write).not.toHaveBeenCalled()
  })

  it('T06.5 密码 / 令牌提示禁止模型代填：即使 confirmed=true 也写 0 字节并交回用户', async () => {
    const fake = fakeDriverHarness()
    const service = new PersistentProcessService({
      driver: fake.driver,
      readAuthority: () => ({ policyGeneration: 1, executionHandle: 'h-1' }),
    })
    const r = await service.start({ scope, script: 'pw' })
    const h = requireHandle(r)
    const c = fake.children[0]!
    c.emit('Enter your Password: ')
    const res = await service.writeInput(scope, h, 'super-secret\n', { confirmed: true })
    expect(res).toEqual({ written: false, bytesWritten: 0, refused: 'password-prompt' })
    expect(c.write).not.toHaveBeenCalled()
    expect(c.stop).toHaveBeenCalledTimes(1)
    expect(service.activeCount).toBe(0)
  })

  it('T06.5 PTY 未通过隔离矩阵与隔离驱动不可用均拒绝且零宿主回落', async () => {
    const fake = fakeDriverHarness()
    const service = new PersistentProcessService({
      driver: fake.driver,
      readAuthority: () => ({ policyGeneration: 1, executionHandle: 'h-1' }),
      ptySupported: () => false,
    })
    await expect(service.start({ scope, command: 'echo hi', pty: true })).rejects.toThrow(
      'E_PTY_UNSUPPORTED',
    )
    expect(fake.driver.spawnProcess).not.toHaveBeenCalled()
    fake.setAvailable(false)
    await expect(service.start({ scope, command: 'echo hi' })).rejects.toThrow(
      'E_PROCESS_UNAVAILABLE',
    )
    expect(fake.driver.spawnProcess).not.toHaveBeenCalled()
  })

  it('T06.6 并发达到每会话配额上限时在创建运行根与 spawn 之前拒绝，不创建额外进程', async () => {
    const fake = fakeDriverHarness()
    const service = new PersistentProcessService({
      driver: fake.driver,
      readAuthority: () => ({ policyGeneration: 1, executionHandle: 'h-1' }),
      getLimits: () => ({ perSession: 1, total: 2, idleMs: 600_000 }),
    })
    const results = await Promise.allSettled([
      service.start({ scope, script: 'a' }),
      service.start({ scope, script: 'b' }),
    ])
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    const rejected = results.find((r) => r.status === 'rejected')
    expect(rejected).toBeDefined()
    if (rejected?.status === 'rejected') {
      expect(String(rejected.reason)).toContain('E_PROCESS_LIMIT')
    }
    expect(fake.driver.spawnProcess).toHaveBeenCalledTimes(1)
    expect(fake.driver.createRunRoot).toHaveBeenCalledTimes(1)
    expect(service.activeCount).toBe(1)
    await expect(service.start({ scope, script: 'c' })).rejects.toThrow('E_PROCESS_LIMIT')
    expect(fake.driver.spawnProcess).toHaveBeenCalledTimes(1)
  })
})

describe.skipIf(process.platform !== 'win32')('T06.3–T06.5 真实 AppContainer 持久管道集成', () => {
  async function makeRealService() {
    const baseDir = mkdtempSync(join(tmpdir(), 'aurora-p06-int-'))
    roots.push(baseDir)
    const driver = createWindowsSandboxDriver({ baseDir })
    realDrivers.push(driver)
    await driver.probe(true)
    const service = new PersistentProcessService({
      driver,
      readAuthority: () => ({ policyGeneration: 1, executionHandle: 'host-int' }),
    })
    return { driver, service }
  }

  it('T06.5 真实管道两轮交互、拒绝输入写 0 字节（broker stdinBytes 核验）与句柄释放', async () => {
    const { service } = await makeRealService()
    const script = [
      'let count=0;',
      "process.stdout.write('INPUT_READY\\n');",
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data',(chunk)=>{",
      '  for (const line of chunk.split(/\\r?\\n/).filter(Boolean)) {',
      "    count++; process.stdout.write('ACK'+count+':'+line+'\\n');",
      '  }',
      '});',
      'setInterval(()=>{},1000);',
    ].join('')
    const started = await service.start({
      scope,
      script,
      readyProbe: { stdout: 'INPUT_READY' },
      readyTimeoutMs: 12000,
      pollIntervalMs: 50,
    })
    expect(started.outcome).toBe('ready')
    if (!started.ready) throw new Error('not ready')

    await service.writeInput(scope, started.handle, 'alpha\n', { confirmed: true })
    await service.writeInput(scope, started.handle, 'beta-中文\n', { confirmed: true })
    let combined = ''
    for (let i = 0; i < 30 && !combined.includes('ACK2:beta-中文'); i++) {
      await new Promise((r) => setTimeout(r, 100))
      const chunk = await service.read(scope, started.handle)
      combined += chunk.text
    }
    expect(combined).toContain('ACK1:alpha')
    expect(combined).toContain('ACK2:beta-中文')
    const k1 = await service.queryKernel(scope, started.handle)
    expect(k1?.stdinBytes).toBe(Buffer.byteLength('alpha\nbeta-中文\n'))

    const rejected = await service.writeInput(scope, started.handle, 'must-not-send\n', {
      confirmed: false,
    })
    expect(rejected).toEqual({ written: false, bytesWritten: 0, refused: 'approval-denied' })
    expect(service.activeCount).toBe(0)
    await new Promise((r) => setTimeout(r, 300))
    expect(await service.queryKernel(scope, started.handle)).toBeNull()

    const pw = await service.start({
      scope,
      script:
        "process.stdout.write('Password: ');process.stdin.on('data',()=>{process.stdout.write('SHOULD_NOT_ECHO');});setInterval(()=>{},1000);",
      readyProbe: { stdout: 'Password:' },
      readyTimeoutMs: 10000,
    })
    expect(pw.outcome).toBe('ready')
    if (!pw.ready) throw new Error('pw not ready')
    const pwWrite = await service.writeInput(scope, pw.handle, 'fake-password\n', {
      confirmed: true,
    })
    expect(pwWrite).toEqual({ written: false, bytesWritten: 0, refused: 'password-prompt' })
    expect(service.activeCount).toBe(0)
    await service.dispose()
  }, 60_000)

  it('T06.3 10 MiB 含分块中文 / ANSI / 伪秘密输出洪峰：缓冲 ≤256 KiB、单次 ≤16 KiB、游标丢失明确、末尾标记正确', async () => {
    const { service } = await makeRealService()
    const script = [
      "const unit=Buffer.from('数据分块中文测试。'.repeat(400));",
      'let sent=0;const total=27*Math.floor(10*1024*1024/27);',
      'function pump(){',
      '  while(sent<total){',
      '    const n=Math.min(4096+(sent%7),total-sent);',
      '    const off=sent%unit.length;',
      '    let part=n<=unit.length-off?unit.subarray(off,off+n):Buffer.concat([unit.subarray(off),unit.subarray(0,n-(unit.length-off))]);',
      '    process.stdout.write(part);sent+=n;',
      '  }',
      "  process.stdout.write('\\x1b[32mSECRETLINE password=flood-secret-123\\x1b[0m\\n');",
      "  process.stdout.write('FLOOD_FINAL_END_MARK\\n');",
      '  setTimeout(()=>{},60000);',
      '}',
      'pump();',
    ].join('')
    const started = await service.start({
      scope,
      script,
      readyProbe: { stdout: 'FLOOD_FINAL_END_MARK' },
      readyTimeoutMs: 20000,
      pollIntervalMs: 60,
    })
    expect(started.outcome).toBe('ready')
    if (!started.ready) throw new Error('flood not ready')
    await new Promise((r) => setTimeout(r, 300))

    let cursor = 0
    let lostFirst = -1
    let tailJoined = ''
    let maxRaw = 0
    let maxRingBytes = 0
    let guard = 0
    while (guard++ < 200) {
      const r = await service.read(scope, started.handle, cursor, 16384)
      if (lostFirst < 0) lostFirst = r.lostBytes
      maxRaw = Math.max(maxRaw, r.rawBytes)
      maxRingBytes = Math.max(maxRingBytes, r.newestByte - r.oldestByte)
      cursor = r.nextCursor
      tailJoined = (tailJoined + r.text).slice(-2000)
      if (r.eof) break
    }
    expect(lostFirst).toBeGreaterThan(10 * 1024 * 1024 - 300 * 1024)
    expect(maxRaw).toBeLessThanOrEqual(16384)
    expect(maxRingBytes).toBeLessThanOrEqual(256 * 1024)
    expect(tailJoined).toContain('FLOOD_FINAL_END_MARK')
    expect(tailJoined).not.toContain('flood-secret-123')
    expect(tailJoined).not.toContain('\x1b')
    expect(tailJoined).not.toContain('�')
    await expect(service.read(scope, started.handle, -5)).rejects.toThrow('E_PROCESS_CURSOR')
    await service.stop(scope, started.handle)
    expect(service.activeCount).toBe(0)
    await service.dispose()
  }, 60_000)

  it('T06.6 PowerShell 与 CMD 均能启动 → 就绪 → 增量日志 → 停止清理', async () => {
    const { service } = await makeRealService()
    for (const shell of ['powershell', 'cmd'] as const) {
      const cmd =
        shell === 'cmd'
          ? "echo shell-start & node -e \"require('fs').writeFileSync('shell-ready.flag','ok');setTimeout(()=>{},60000)\""
          : "Write-Output 'ps-start'; node -e \"require('fs').writeFileSync('ps-ready.flag','ok');setTimeout(()=>{},60000)\""
      const started = await service.start({
        scope,
        command: cmd,
        shell,
        readyProbe: { file: shell === 'cmd' ? 'shell-ready.flag' : 'ps-ready.flag' },
        readyTimeoutMs: 15000,
      })
      expect(started.outcome).toBe('ready')
      if (!started.ready) continue
      await service.stop(scope, started.handle)
      expect(service.activeCount).toBe(0)
    }
    await service.dispose()
  }, 90_000)

  it('T06.5 pty:true 真实环境返回 E_PTY_UNSUPPORTED，不在宿主或手动终端启动任何进程', async () => {
    const { service } = await makeRealService()
    await expect(
      service.start({ scope, command: 'echo should-never-run', pty: true }),
    ).rejects.toThrow('E_PTY_UNSUPPORTED')
    expect(service.activeCount).toBe(0)
    await service.dispose()
  }, 30_000)

  it('T06.4 跨会话伪造句柄读写拒绝与撤权清理在真实驱动生效', async () => {
    const { service } = await makeRealService()
    const r = await service.start({ scope, script: 'setInterval(()=>{},10000)' })
    const h = requireHandle(r)
    const other: ProcessScope = { ...scope, sessionId: 's-b' }
    await expect(service.read(other, h)).rejects.toThrow('E_PROCESS_UNAVAILABLE')
    await expect(service.writeInput(other, h, 'cross', { confirmed: true })).rejects.toThrow(
      'E_PROCESS_UNAVAILABLE',
    )
    expect(service.activeCount).toBe(1)
    await expect(service.stop({ ...scope, workspaceId: 'other-root' }, h)).rejects.toThrow(
      'E_PROCESS_UNAVAILABLE',
    )
    await service.stop(scope, h)
    expect(service.activeCount).toBe(0)
    await service.dispose()
  }, 45_000)
})
