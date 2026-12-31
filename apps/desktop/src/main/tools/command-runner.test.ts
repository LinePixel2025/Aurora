/**
 * 真实 PowerShell 执行器单测（docs/06 §11、step 3）。
 *
 * 这里**真启动 powershell.exe**（离线可跑）：编码、退出码、cwd、超时杀进程树、abort
 * 这些行为只有真跑进程才验证得了，假 runner 覆盖不到。非 Windows 平台整体跳过
 * （执行器本身只面向 Windows）。
 */
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createCommandRunner, terminateProcessTree } from './command-runner.js'
import { createCommandPolicyRuntime } from './command-execution-policy.js'
import { createDefaultSettings } from '@aurora/shared'

const WORK_DIR = process.cwd()
const runner = createCommandRunner({ defaultCwd: WORK_DIR })
const TIMEOUT = 20_000

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

describe.skipIf(process.platform !== 'win32')('createCommandRunner（真实 PowerShell）', () => {
  it(
    '执行 echo：拿到 stdout、退出码 0、未超时',
    async () => {
      const result = await runner({ command: 'echo AURORA_TERMINAL_OK', timeoutMs: TIMEOUT })

      expect(result.stdout).toContain('AURORA_TERMINAL_OK')
      expect(result.exitCode).toBe(0)
      expect(result.timedOut).toBe(false)
      expect(result.aborted).toBe(false)
      // 回带原始命令（内核渲染头部要用）
      expect(result.command).toBe('echo AURORA_TERMINAL_OK')
    },
    TIMEOUT,
  )

  it(
    '中文输出不乱码（编码回归：不设 OutputEncoding 时 PowerShell 5.1 会按 GBK 输出）',
    async () => {
      const result = await runner({
        command: "Write-Output '中文输出测试'",
        timeoutMs: TIMEOUT,
      })

      expect(result.stdout).toContain('中文输出测试')
      // 乱码的典型症状：字节流被按错误编码解码，出现替换字符
      expect(result.stdout).not.toContain('\uFFFD')
      expect(result.exitCode).toBe(0)
    },
    TIMEOUT,
  )

  it(
    '原生命令中文输出不乱码（chcp 65001 回归）',
    async () => {
      const result = await runner({
        command: 'cmd /c echo 中文原生命令输出',
        timeoutMs: TIMEOUT,
      })

      expect(result.stdout).toContain('中文原生命令输出')
      expect(result.stdout).not.toContain('\uFFFD')
      expect(result.exitCode).toBe(0)
    },
    TIMEOUT,
  )

  it(
    'stderr 单独采集',
    async () => {
      const result = await runner({
        command: "[Console]::Error.WriteLine('BOOM')",
        timeoutMs: TIMEOUT,
      })

      expect(result.stderr).toContain('BOOM')
      // WriteLine 到 stderr 不影响退出码
      expect(result.exitCode).toBe(0)
    },
    TIMEOUT,
  )

  it(
    '退出码原样回带（exit 3）',
    async () => {
      const result = await runner({ command: 'exit 3', timeoutMs: TIMEOUT })

      expect(result.exitCode).toBe(3)
      expect(result.timedOut).toBe(false)
    },
    TIMEOUT,
  )

  it(
    'cwd 生效（Get-Location 返回传入的目录）',
    async () => {
      const cwd = tmpdir()
      const result = await runner({ command: '(Get-Location).Path', cwd, timeoutMs: TIMEOUT })

      // 8.3 短路径与长路径可能同时存在：`tmpdir()` 在部分机器返回 `RUNNER~1` 短路径，
      // 而 PowerShell 的 `(Get-Location).Path` 打长路径；逐字比较会假红（CI Windows Server 实测）。
      const canonical = (path: string) =>
        realpathSync.native(path.replace(/[\\/]+$/, '')).toLowerCase()

      expect(canonical(result.cwd)).toBe(canonical(cwd))
      expect(canonical(result.stdout.trim())).toBe(canonical(cwd))
      expect(result.exitCode).toBe(0)
    },
    TIMEOUT,
  )

  it(
    '超时按进程树终止：Start-Sleep 10s 在 800ms 超时后被真的杀掉',
    async () => {
      const result = await runner({ command: 'Start-Sleep -Seconds 10', timeoutMs: 800 })

      expect(result.timedOut).toBe(true)
      expect(result.aborted).toBe(false)
      // 关键证据：远小于命令自身的 10s，说明进程被杀了而不是等它睡完
      expect(result.durationMs).toBeLessThan(4_000)
    },
    TIMEOUT,
  )

  it(
    '超时杀的是整棵进程树：孙进程也活不到干完活（marker 文件不出现）',
    async () => {
      const marker = join(tmpdir(), `aurora-tree-kill-${process.pid}-${Date.now()}.txt`)
      // 孙进程 4 秒后写 marker；外层只负责睡（20s）——如果只杀直接子进程，
      // 孙进程会活下来并在 4 秒后把 marker 写出来（child.kill() 在 Windows 上就是这个结果）。
      const grandchild = `Start-Sleep -Seconds 4; Set-Content -LiteralPath '${marker}' -Value alive`
      const command =
        "Start-Process -FilePath 'powershell.exe' -NoNewWindow -ArgumentList " +
        `'-NoProfile','-NonInteractive','-Command','${grandchild.replace(/'/g, "''")}'; ` +
        'Start-Sleep -Seconds 20'

      const result = await runner({ command, timeoutMs: 1_200 })
      expect(result.timedOut).toBe(true)
      expect(result.durationMs).toBeLessThan(4_000)

      // 等过孙进程自己的 4 秒期限
      await delay(4_500)
      const survived = existsSync(marker)
      if (survived) rmSync(marker, { force: true })
      expect(survived).toBe(false)
    },
    TIMEOUT,
  )

  it(
    '已 abort 的 signal：返回 aborted，且 2s 内收尾',
    async () => {
      const controller = new AbortController()
      controller.abort()
      const started = Date.now()

      const result = await runner({
        command: 'Start-Sleep -Seconds 10',
        timeoutMs: TIMEOUT,
        signal: controller.signal,
      })

      expect(result.aborted).toBe(true)
      expect(result.timedOut).toBe(false)
      expect(Date.now() - started).toBeLessThan(2_000)
    },
    TIMEOUT,
  )

  it(
    '不存在的 cwd 回落到 defaultCwd（不让 spawn 直接挂掉）',
    async () => {
      const result = await runner({
        command: '(Get-Location).Path',
        cwd: 'D:\\aurora-not-exists-测试目录',
        timeoutMs: TIMEOUT,
      })

      expect(result.cwd).toBe(WORK_DIR)
      expect(result.exitCode).toBe(0)
    },
    TIMEOUT,
  )

  it(
    'terminateProcessTree 对不存在的 PID 也是安全的 no-op',
    async () => {
      await expect(terminateProcessTree(undefined)).resolves.toBeUndefined()
      // 一个几乎不可能存在的 PID：taskkill 报错被吞掉，不允许抛
      await expect(terminateProcessTree(2_147_483_647)).resolves.toBeUndefined()
    },
    TIMEOUT,
  )
})

/**
 * CMD 适配器真启动 cmd.exe：重点验证 PowerShell 的参数 / 编码前导没有漏进来，
 * 以及引号、操作符、重定向、退出码与中文输出在 `cmd /d /s /c` 下保持原义。
 */
describe.skipIf(process.platform !== 'win32')('createCommandRunner（真实 CMD）', () => {
  const runCmd = (command: string, timeoutMs = TIMEOUT) =>
    runner({ command, shell: 'cmd', timeoutMs })

  it(
    '执行普通命令并回带 stdout、退出码 0 与所选 Shell',
    async () => {
      const result = await runCmd('echo AURORA_CMD_OK')
      expect(result.stdout.trim()).toBe('AURORA_CMD_OK')
      expect(result.exitCode).toBe(0)
      expect(result.timedOut).toBe(false)
      expect(result.command).toBe('echo AURORA_CMD_OK')
    },
    TIMEOUT,
  )

  it(
    '中文输出不乱码',
    async () => {
      const result = await runCmd('echo 中文 CMD 输出测试')
      expect(result.stdout).toContain('中文 CMD 输出测试')
      expect(result.stdout).not.toContain('\uFFFD')
      expect(result.exitCode).toBe(0)
    },
    TIMEOUT,
  )

  it(
    'stderr 与 stdout 使用同一代码页解码，且不混入代码页回显',
    async () => {
      const result = await runCmd('echo CMD错误输出 1>&2')
      expect(result.stdout).toBe('')
      expect(result.stderr).toContain('CMD错误输出')
      expect(result.stderr).not.toContain('\uFFFD')
      expect(result.exitCode).toBe(0)
    },
    TIMEOUT,
  )

  it(
    '保留引号、环境变量、命令分隔符与管道语义',
    async () => {
      const result = await runCmd('echo cmd_value|findstr /x cmd_value&&echo A&&echo B')
      expect(result.stdout).toContain('cmd_value')
      expect(result.stdout).toContain('A')
      expect(result.stdout).toContain('B')
      expect(result.exitCode).toBe(0)
    },
    TIMEOUT,
  )

  it(
    '重定向与含空格路径都交给 CMD 原义解析',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'aurora cmd redirect '))
      const marker = join(dir, 'output file.txt')
      try {
        const result = await runCmd(`echo AURORA_REDIRECT>"${marker}"`)
        expect(result.exitCode).toBe(0)
        expect(existsSync(marker)).toBe(true)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
    TIMEOUT,
  )

  it(
    '非零退出码原样回带',
    async () => {
      const result = await runCmd('exit /b 3')
      expect(result.exitCode).toBe(3)
      expect(result.timedOut).toBe(false)
    },
    TIMEOUT,
  )

  it(
    'cwd 生效，超时会终止命令',
    async () => {
      const cwd = tmpdir()
      const where = await runner({
        command: 'cd',
        shell: 'cmd',
        cwd,
        timeoutMs: TIMEOUT,
      })
      expect(where.exitCode).toBe(0)
      expect(where.cwd).toBe(cwd)

      const timed = await runner({
        command: 'ping -n 6 127.0.0.1 >nul',
        shell: 'cmd',
        cwd,
        timeoutMs: 800,
      })
      expect(timed.timedOut).toBe(true)
      expect(timed.durationMs).toBeLessThan(4_000)
    },
    TIMEOUT,
  )
})

/**
 * 项目根边界（v13，docs/06 §11.1）：`cwd` 与文件类工具走同一套 realpath 前缀校验。
 *
 * 成对断言 —— 越界**不执行**、显式放行才**能执行**；否则「边界生效」这句话在单测里无从证伪。
 * 真磁盘（`mkdtemp`）而不是桩：校验里含 `realpath`，桩证明不了 Windows 上的真实返回。
 */
describe.skipIf(process.platform !== 'win32')('createCommandRunner 的 cwd 边界校验', () => {
  const root = mkdtempSync(join(tmpdir(), 'aurora-cmd-root-'))
  const outside = mkdtempSync(join(tmpdir(), 'aurora-cmd-out-'))
  const guarded = createCommandRunner({ defaultCwd: root, workspaceRoot: () => root })
  // 副作用文件写在**越界目录**里：命令真的执行了才会出现
  const marker = join(outside, 'aurora-cwd-boundary.txt')
  rmSync(marker, { force: true })

  it(
    'cwd 在项目根之外：不执行命令，回带「cwd 在项目根之外」',
    async () => {
      const result = await guarded({
        command: `Set-Content -LiteralPath '${marker}' -Value ran`,
        cwd: outside,
        timeoutMs: TIMEOUT,
      })

      expect(result.exitCode).not.toBe(0)
      expect(result.stderr).toContain('cwd 在项目根之外')
      expect(existsSync(marker)).toBe(false)
    },
    TIMEOUT,
  )

  it(
    'cwd 越界但显式放行（allowOutside）：命令真的执行',
    async () => {
      const result = await guarded({
        command: `Set-Content -LiteralPath '${marker}' -Value ran`,
        cwd: outside,
        allowOutside: true,
        timeoutMs: TIMEOUT,
      })

      expect(result.exitCode).toBe(0)
      expect(existsSync(marker)).toBe(true)
      rmSync(marker, { force: true })
    },
    TIMEOUT,
  )

  it(
    'cwd 在项目根之内：不受影响，照常执行',
    async () => {
      const inside = join(root, 'aurora-inside.txt')
      rmSync(inside, { force: true })
      const result = await guarded({
        command: `Set-Content -LiteralPath '${inside}' -Value ran`,
        cwd: root,
        timeoutMs: TIMEOUT,
      })

      expect(result.exitCode).toBe(0)
      expect(existsSync(inside)).toBe(true)
      rmSync(inside, { force: true })
    },
    TIMEOUT,
  )

  it(
    '未配置 workspaceRoot：与 v13 之前一致（越界 cwd 照常执行）',
    async () => {
      const unguarded = createCommandRunner({ defaultCwd: root })
      const result = await unguarded({
        command: `Set-Content -LiteralPath '${marker}' -Value ran`,
        cwd: outside,
        timeoutMs: TIMEOUT,
      })

      expect(result.exitCode).toBe(0)
      expect(existsSync(marker)).toBe(true)
      rmSync(marker, { force: true })
    },
    TIMEOUT,
  )

  it(
    '判定与执行取值时刻不同步（切项目竞态）：按新根判定、旧根烘焙的 cwd 被拒（fail-closed）',
    async () => {
      // 复现「sync() 之后烘焙」的时序：请求对象在旧根（R1）有效时构造，
      // 随后用户切项目 → guard 的 workspaceRoot live getter 返回新根（R2）。
      let liveRoot = mkdtempSync(join(tmpdir(), 'aurora-cmd-race-old-'))
      const newRoot = mkdtempSync(join(tmpdir(), 'aurora-cmd-race-new-'))
      const racing = createCommandRunner({ defaultCwd: liveRoot, workspaceRoot: () => liveRoot })
      // 副作用文件写在**旧根**里：命令真的执行了才会出现
      const staleMarker = join(liveRoot, 'aurora-race-marker.txt')
      rmSync(staleMarker, { force: true })
      // 「旧根烘焙」的请求：cwd 是真实的旧根目录（在新根视角下就是普通根外目录）
      const bakedRequest = {
        command: `Set-Content -LiteralPath '${staleMarker}' -Value ran`,
        cwd: liveRoot,
        timeoutMs: TIMEOUT,
      }
      // 模拟切换项目：判定根换成新根（两个都是真实目录，realpath 前缀校验可判）
      liveRoot = newRoot

      const result = await racing(bakedRequest)

      // fail-closed：机器放行不再带 allowOutside，旧根 cwd 在新根视角下越界 → 不启动进程
      expect(result.exitCode).not.toBe(0)
      expect(result.stderr).toContain('cwd 在项目根之外')
      // 命令真的没跑：旧根里没有副作用文件
      expect(existsSync(staleMarker)).toBe(false)
    },
    TIMEOUT,
  )
})

/**
 * T01.3 启动前复核：策略拒绝 / 旧批准失效时，副作用文件不出现（进程真的没启动）。
 * 允许对照使用同一条命令与同一个夹具目录，证明拒绝不是命令自身失败。
 */
describe.skipIf(process.platform !== 'win32')('createCommandRunner 的启动前策略复核', () => {
  const root = mkdtempSync(join(tmpdir(), 'aurora-cmd-policy-'))
  const otherRoot = mkdtempSync(join(tmpdir(), 'aurora-cmd-policy-other-'))
  const marker = join(root, 'marker.txt')
  const settings = createDefaultSettings()
  let projectRoot = root
  const runtime = createCommandPolicyRuntime({
    getSettings: () => settings,
    sessionPermission: async () => undefined,
    sessionProjectId: () => 'p1',
    sessionProjectRoot: () => projectRoot,
    restricted: () => false,
    executionHandle: 'handle-1',
  })
  const runner = createCommandRunner({
    defaultCwd: root,
    workspaceRoot: () => projectRoot,
    executionHandle: () => runtime.handle(),
    authorize: (request) =>
      runtime.evaluate({
        sessionId: request.sessionId,
        origin: request.origin,
        confirmation: request.confirmation,
        ...(request.signal === undefined ? {} : { signal: request.signal }),
        ...(request.policyGeneration === undefined
          ? {}
          : { policyGeneration: request.policyGeneration }),
        ...(request.executionHandle === undefined
          ? {}
          : { executionHandle: request.executionHandle }),
      }),
  })
  const command = `Set-Content -LiteralPath '${marker}' -Value ran`
  const baseRequest = {
    command,
    cwd: root,
    sessionId: 's1',
    origin: 'chat',
    confirmation: 'machine' as const,
  }

  it('无批准、撤销、来源拒绝与句柄变化：零启动，标记文件不出现', async () => {
    const generation = await runtime.generation('s1')
    rmSync(marker, { force: true })
    const denied = [
      await runner({ ...baseRequest, confirmation: undefined, policyGeneration: generation }), // 缺确认
      await runner({ ...baseRequest, origin: 'unknown', policyGeneration: generation }),
      await runner({ ...baseRequest, sessionId: '', policyGeneration: generation }),
      await runner({ ...baseRequest, policyGeneration: generation, executionHandle: 'old' }),
      await runner({
        ...baseRequest,
        policyGeneration: generation,
        executionHandle: runtime.handle(),
        signal: AbortSignal.abort(),
      }),
    ]
    for (const result of denied) {
      expect(result.exitCode).not.toBe(0)
      expect(result.stderr).toContain('命令未执行')
    }
    expect(existsSync(marker)).toBe(false)
  })

  it('批准后切换项目 / 改档位：旧代次失效，零启动；重新批准后恰好执行一次', async () => {
    rmSync(marker, { force: true })
    const generation = await runtime.generation('s1')
    const context = {
      ...baseRequest,
      policyGeneration: generation,
      executionHandle: runtime.handle(),
    }
    settings.agent.permissionMode = 'readonly'
    const readonly = await runner(context)
    expect(readonly.stderr).toContain('命令未执行')
    expect(existsSync(marker)).toBe(false)

    settings.agent.permissionMode = 'auto'
    const stale = await runner(context)
    expect(stale.stderr).toContain('policy-changed')
    expect(existsSync(marker)).toBe(false)

    const freshGeneration = await runtime.generation('s1')
    const allowed = await runner({
      ...context,
      policyGeneration: freshGeneration,
      executionHandle: runtime.handle(),
    })
    expect(allowed.exitCode).toBe(0)
    expect(existsSync(marker)).toBe(true)
  })

  it('批准后切换项目（根绑定变化）：旧代次失效，零启动', async () => {
    rmSync(marker, { force: true })
    projectRoot = root
    const generation = await runtime.generation('s1')
    const context = {
      ...baseRequest,
      policyGeneration: generation,
      executionHandle: runtime.handle(),
    }
    // 模拟会话切换项目绑定：项目根换成另一个真实目录。
    projectRoot = otherRoot
    const switched = await runner(context)
    expect(switched.stderr).toContain('policy-changed')
    expect(existsSync(marker)).toBe(false)
    projectRoot = root
  })
})
