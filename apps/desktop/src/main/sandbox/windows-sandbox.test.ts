import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BROKER_CS } from './broker-source.js'
import { createWindowsSandboxDriver, type WindowsSandboxDriver } from './windows-sandbox.js'

const substSnapshot = (): string =>
  process.platform === 'win32' ? execFileSync('subst', { encoding: 'utf8' }) : ''

const cleanupRoots: string[] = []
const drivers: WindowsSandboxDriver[] = []

afterEach(async () => {
  for (const driver of drivers.splice(0)) await driver.dispose()
  for (const dir of cleanupRoots.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

describe.skipIf(process.platform !== 'win32')('Windows AppContainer 隔离执行端', () => {
  it('内嵌 C# broker 源码可被 Windows PowerShell 5.1 Add-Type 直接编译', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aurora-sbx-compile-'))
    cleanupRoots.push(dir)
    const cs = join(dir, 'SandboxBroker.cs')
    writeFileSync(cs, BROKER_CS, 'utf8')
    const ps1 = join(dir, 'compile.ps1')
    writeFileSync(
      ps1,
      `try { Add-Type -Path '${cs}' -ErrorAction Stop; 'OK' } catch { $_.Exception.ToString(); exit 1 }`,
      'utf8',
    )
    const out = execFileSync('powershell.exe', ['-NoProfile', '-File', ps1], { encoding: 'utf8' })
    expect(out).toContain('OK')
  }, 30_000)
  it('真实驱动探针通过；命令在私有工作副本执行，宿主项目无副作用、环境秘密不外传', async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'aurora-sbx-base-'))
    const projectRoot = mkdtempSync(join(tmpdir(), 'aurora-sbx-proj-'))
    cleanupRoots.push(baseDir, projectRoot)
    writeFileSync(join(projectRoot, 'input.txt'), 'HOST_INPUT_42', 'utf8')

    const priorSecret = process.env['AURORA_FIXTURE_SECRET']
    process.env['AURORA_FIXTURE_SECRET'] = 'host-secret-must-not-leak'
    const driver = createWindowsSandboxDriver({ baseDir })
    drivers.push(driver)
    try {
      const probed = await driver.probe(true)
      expect(probed.detail).toBe('AppContainer 隔离驱动正反例通过')
      expect(probed.state).toBe('ready')
      expect(probed.available).toBe(true)

      const result = await driver.runCommand({
        shell: 'cmd',
        command: 'type input.txt & if defined AURORA_FIXTURE_SECRET echo SECRET_LEAK',
        cwd: projectRoot,
        projectRoot,
        timeoutMs: 10_000,
      })
      expect(result.exitCode).toBe(0)
      expect(result.stdout).toContain('HOST_INPUT_42')
      expect(result.stdout).not.toContain('SECRET_LEAK')

      const writeHostProbe = await driver.runCommand({
        shell: 'cmd',
        command: 'echo sandbox-only> only-in-sandbox.txt',
        cwd: projectRoot,
        projectRoot,
        timeoutMs: 10_000,
      })
      expect(writeHostProbe.exitCode).toBe(0)
      expect(existsSync(join(projectRoot, 'only-in-sandbox.txt'))).toBe(false)
      expect(readFileSync(join(projectRoot, 'input.txt'), 'utf8')).toBe('HOST_INPUT_42')
      const leakedSubst = substSnapshot()
        .split(/\r?\n/)
        .filter((line) => line.toLowerCase().includes(baseDir.toLowerCase()))
      expect(leakedSubst).toEqual([])
    } finally {
      if (priorSecret === undefined) delete process.env['AURORA_FIXTURE_SECRET']
      else process.env['AURORA_FIXTURE_SECRET'] = priorSecret
    }
  }, 60_000)

  it('隔离执行超时终止整棵后代树且 active 清零；运行目录清理', async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'aurora-sbx-timeout-'))
    cleanupRoots.push(baseDir)
    const driver = createWindowsSandboxDriver({ baseDir })
    drivers.push(driver)
    await driver.probe(true)
    const rootDir = driver.createRunRoot(undefined)
    writeFileSync(
      join(rootDir, 'work', 'tree.cjs'),
      "const cp=require('node:child_process');cp.spawn(process.env.ComSpec,['/d','/q','/c','ping -n 30 127.0.0.1 >nul'],{stdio:'ignore'});setTimeout(()=>{},20000);",
      'utf8',
    )
    const handle = await driver.spawnProcess({
      exe: 'node',
      args: ['tree.cjs'],
      rootDir,
      cwd: join(rootDir, 'work'),
      timeoutMs: 1000,
    })
    const exit = await handle.exit
    expect(exit.timedOut).toBe(true)
    expect(exit.active).toBe(0)
    driver.removeRunRoot(rootDir)
    expect(existsSync(rootDir)).toBe(false)
  }, 45_000)

  it('驱动不可用（broker 不可执行）时拒绝执行，零宿主回落与零文件副作用', async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'aurora-sbx-down-'))
    const projectRoot = mkdtempSync(join(tmpdir(), 'aurora-sbx-down-proj-'))
    cleanupRoots.push(baseDir, projectRoot)
    const driver = createWindowsSandboxDriver({
      baseDir,
      powershellPath: join(baseDir, 'missing-powershell.exe'),
      brokerReadyTimeoutMs: 3000,
    })
    drivers.push(driver)
    const probed = await driver.probe(true)
    expect(probed.available).toBe(false)
    expect(driver.status().available).toBe(false)
    const result = await driver.runCommand({
      shell: 'cmd',
      command: 'echo must-not-run> leaked.txt',
      cwd: projectRoot,
      projectRoot,
      timeoutMs: 5000,
    })
    expect(result.exitCode).toBeNull()
    expect(result.stderr).toContain('isolation-unavailable')
    expect(existsSync(join(projectRoot, 'leaked.txt'))).toBe(false)
  }, 30_000)
})
