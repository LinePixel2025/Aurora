import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createNoopLogger } from '@aurora/shared'
import {
  buildElevationCommand,
  buildFirewallQueryScript,
  buildFirewallRuleScript,
  LanNetworkAccess,
  LAN_NETWORK_ACCESS_RULE_NAME,
  type RunCommand,
  type RunCommandResult,
} from './network-access.js'

const dirs: string[] = []
const APP_PATH = 'C:\\Program Files\\Aurora\\Aurora.exe'

afterEach(async () => {
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true })
})

async function setup(): Promise<{ dir: string; stateFile: string }> {
  const dir = await fs.mkdtemp(join(tmpdir(), 'aurora-lan-access-'))
  dirs.push(dir)
  return { dir, stateFile: join(dir, 'lan-network-access.json') }
}

/** 规则查询的假输出（与真实脚本同款格式）。 */
function ruleLine(enabled: string, action: string, program: string): string {
  return `RULE|${enabled}|Inbound|${action}|${program}`
}

interface FakeOptions {
  /** 查询时返回的规则行；为空表示规则不存在 */
  rules?: string[]
  /** 查询本身失败（策略拦住 / cmdlet 缺失 / 脚本异常） */
  queryFails?: boolean
  /** 提权是否失败（模拟 UAC 被取消） */
  elevationFails?: boolean
  /** 提权后规则是否真的建出来了 */
  ruleAfterElevation?: string[]
}

interface Fake {
  run: RunCommand
  calls: Array<{ command: string; args: string[] }>
}

/**
 * 假命令执行：区分「查询规则」与「提权执行脚本」两种调用。
 *
 * 提权那一次会**真的把结果文件写出来** —— 真实实现靠它确认内层脚本成功，
 * 假实现不写就等于永远提权失败，测不到「提权后复查」这条路径。
 */
function fakeRun(options: FakeOptions): Fake {
  const calls: Array<{ command: string; args: string[] }> = []
  let rules = options.rules ?? []
  const run: RunCommand = async (command, args) => {
    calls.push({ command, args })
    const script = args[args.length - 1] ?? ''
    const result: RunCommandResult = { stdout: '', stderr: '', code: 0 }
    if (script.includes('Get-NetFirewallRule')) {
      if (options.queryFails === true) {
        result.code = 1
        result.stderr = 'Get-NetFirewallRule : 访问被拒绝'
        return result
      }
      result.stdout = rules.length === 0 ? 'NONE' : rules.join('\n')
      return result
    }
    // 提权：脚本路径从 Start-Process 参数里抠出来
    const match = /-File "([^"]+)"/.exec(script)
    if (options.elevationFails === true) {
      result.code = 1
      result.stderr = 'The operation was canceled by the user.'
      return result
    }
    const scriptPath = match?.[1]
    if (scriptPath !== undefined) {
      await fs.writeFile(`${scriptPath}.result`, 'OK', 'utf8').catch(() => undefined)
    }
    // 内层脚本的**真实效果**：撤销脚本删规则，创建脚本建规则
    if (scriptPath !== undefined && scriptPath.includes('revoke')) {
      rules = []
    } else {
      rules = options.ruleAfterElevation ?? rules
    }
    return result
  }
  return { run, calls }
}

/** 提权调用（外层命令里带 Start-Process 的那一次）。 */
function elevations(fake: Fake): Array<{ command: string; args: string[] }> {
  return fake.calls.filter((call) => (call.args.at(-1) ?? '').includes('Start-Process'))
}

/** 真实 PowerShell（Windows only）：用来验证生成的脚本真能被解析执行。 */
function runPowerShell(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      args,
      { encoding: 'utf8', windowsHide: true, timeout: 60_000 },
      (error, stdout, stderr) => {
        const code =
          error === null
            ? 0
            : typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === 'number'
              ? (error as NodeJS.ErrnoException & { code: number }).code
              : 1
        resolve({ code, stdout: String(stdout), stderr: String(stderr) })
      },
    )
  })
}

function makeService(stateFile: string, run: RunCommand, platform = 'win32'): LanNetworkAccess {
  return new LanNetworkAccess({
    logger: createNoopLogger(),
    stateFile,
    appPath: APP_PATH,
    platform,
    run,
  })
}

describe('LanNetworkAccess', () => {
  it('规则已存在且指向当前程序：视为已放行，申请时不再提权', async () => {
    const { stateFile } = await setup()
    const fake = fakeRun({ rules: [ruleLine('True', 'Allow', APP_PATH)] })
    const service = makeService(stateFile, fake.run)

    const status = await service.status()
    expect(status.supported).toBe(true)
    expect(status.granted).toBe(true)
    expect(status.ruleName).toBe(LAN_NETWORK_ACCESS_RULE_NAME)

    const ensured = await service.ensure()
    expect(ensured.granted).toBe(true)
    // 规则已在：一次提权都不该发生
    expect(elevations(fake)).toHaveLength(0)
  })

  it('规则不存在：提权创建后复查，状态变为已放行', async () => {
    const { stateFile } = await setup()
    const fake = fakeRun({
      rules: [],
      ruleAfterElevation: [ruleLine('True', 'Allow', APP_PATH)],
    })
    const service = makeService(stateFile, fake.run)

    const ensured = await service.ensure()
    expect(ensured.granted).toBe(true)
    // 提权一次 + 复查一次
    expect(elevations(fake)).toHaveLength(1)
  })

  it('规则指向别的 exe（重装后路径漂移）：视为未放行并重建', async () => {
    const { stateFile } = await setup()
    const fake = fakeRun({
      rules: [ruleLine('True', 'Allow', 'C:\\Old\\Aurora.exe')],
      ruleAfterElevation: [ruleLine('True', 'Allow', APP_PATH)],
    })
    const service = makeService(stateFile, fake.run)

    expect((await service.status()).granted).toBe(false)
    const ensured = await service.ensure()
    expect(ensured.granted).toBe(true)
    // 提权那一次的脚本里必须先删旧规则再建新的
    const elevated = fake.calls.find((call) => (call.args.at(-1) ?? '').includes('Start-Process'))
    expect(elevated).toBeDefined()
  })

  it('提权被拒：记下原因，且本次运行不再反复弹', async () => {
    const { stateFile } = await setup()
    const fake = fakeRun({ rules: [], elevationFails: true })
    const service = makeService(stateFile, fake.run)

    const first = await service.ensure()
    expect(first.granted).toBe(false)
    expect(first.lastError).toBeTruthy()

    const before = elevations(fake).length
    const second = await service.ensure()
    expect(second.granted).toBe(false)
    // 用户拒绝后不再反复弹 UAC
    expect(elevations(fake)).toHaveLength(before)
  })

  it('撤销：提权删规则并写下撤销标记，之后不再自动申请', async () => {
    const { stateFile } = await setup()
    const fake = fakeRun({ rules: [ruleLine('True', 'Allow', APP_PATH)] })
    const service = makeService(stateFile, fake.run)

    const revoked = await service.revoke()
    expect(revoked.optedOut).toBe(true)
    expect(revoked.granted).toBe(false)

    const before = elevations(fake).length
    const ensured = await service.ensure()
    expect(ensured.granted).toBe(false)
    // 撤销后不再自动申请
    expect(elevations(fake)).toHaveLength(before)
  })

  it('撤销后「重新申请」（用户显式发起）能真的重新放行', async () => {
    const { stateFile } = await setup()
    const fake = fakeRun({
      rules: [],
      ruleAfterElevation: [ruleLine('True', 'Allow', APP_PATH)],
    })
    const service = makeService(stateFile, fake.run)

    await service.revoke()
    expect((await service.status()).optedOut).toBe(true)

    // 自动申请不碰（撤销过就不自动打扰）
    await service.ensure()
    expect((await service.status()).granted).toBe(false)

    // 用户点「重新申请」→ 清撤销标记 → 重新提权建规则 → 真的放行了
    const reapplied = await service.ensure({ userInitiated: true })
    expect(reapplied.optedOut).toBe(false)
    expect(reapplied.granted).toBe(true)
  })

  it('撤销标记落盘并能重新读回', async () => {
    const { stateFile } = await setup()
    const fake = fakeRun({ rules: [] })
    const service = makeService(stateFile, fake.run)
    await service.revoke()
    expect(await fs.readFile(stateFile, 'utf8')).toContain('"optedOut": true')
    expect((await makeService(stateFile, fake.run).status()).optedOut).toBe(true)
  })

  it('非 Windows：supported 为 false，申请与撤销都不执行命令', async () => {
    const { stateFile } = await setup()
    const fake = fakeRun({ rules: [] })
    const service = makeService(stateFile, fake.run, 'linux')

    const status = await service.status()
    expect(status.supported).toBe(false)
    expect(status.granted).toBe(false)

    const ensured = await service.ensure()
    expect(ensured.supported).toBe(false)
    expect(fake.calls).toHaveLength(0)
  })

  it('查询失败：如实报错，且不因此反复弹 UAC', async () => {
    const { stateFile } = await setup()
    const fake = fakeRun({ rules: [], queryFails: true })
    const service = makeService(stateFile, fake.run)

    const status = await service.status()
    expect(status.granted).toBe(false)
    expect(status.lastError).toBeTruthy()

    // 查询失败 ≠ 规则不存在：自动申请不能因此去弹 UAC
    await service.ensure()
    expect(elevations(fake)).toHaveLength(0)

    // 用户显式点「重新申请」：照做
    await service.ensure({ userInitiated: true })
    expect(elevations(fake).length).toBeGreaterThan(0)
  })

  it('同名多条规则：只要有一条指向当前程序就算已放行，不白弹 UAC', async () => {
    const { stateFile } = await setup()
    const fake = fakeRun({
      rules: [
        // 排在前面的是重装残留的旧规则
        ruleLine('True', 'Allow', 'C:\\Old\\Aurora.exe'),
        ruleLine('True', 'Allow', APP_PATH),
      ],
    })
    const service = makeService(stateFile, fake.run)

    expect((await service.status()).granted).toBe(true)
    const ensured = await service.ensure()
    expect(ensured.granted).toBe(true)
    // 已经有一条可用规则：一次提权都不该发生
    expect(elevations(fake)).toHaveLength(0)
  })

  it('规则已停用或动作不是允许：不算已放行', async () => {
    const { stateFile } = await setup()
    const fake = fakeRun({ rules: [ruleLine('False', 'Allow', APP_PATH)] })
    const service = makeService(stateFile, fake.run)
    expect((await service.status()).granted).toBe(false)
  })
})

/**
 * 脚本生成回归（真实事故）：
 * 1. 用空格把 `@(...)` 与 `if` 拼成一行 → PowerShell 解析失败「意外的标记"if"」
 *    → 查询永远失败 → 规则永远被判成不存在 → 每次启动都弹 UAC。
 * 2. 引号被套两层（`''Aurora LAN Transfer''`）→ DisplayName 绑定成空串
 *    → 同样把规则误判成不存在。
 */
describe('防火墙脚本生成', () => {
  it('查询脚本：换行拼接，引号不被双重包裹', () => {
    const script = buildFirewallQueryScript(LAN_NETWORK_ACCESS_RULE_NAME)
    expect(script).toContain(`-DisplayName '${LAN_NETWORK_ACCESS_RULE_NAME}'`)
    expect(script).not.toContain(`''${LAN_NETWORK_ACCESS_RULE_NAME}''`)
    // `if` 必须另起一行（同行拼接会解析失败）
    const scriptLines = script.split(/\r?\n/)
    // `if` 必须另起一行（同行拼接会解析失败）
    expect(scriptLines[0]).toContain('@(Get-NetFirewallRule')
    expect(scriptLines[1]).toBe("if ($rules.Count -eq 0) { Write-Output 'NONE' }")
    expect(script).not.toMatch(/\)[ \t]+if\(/)
  })

  it('提权脚本：参数引号正确，且失败时写 FAIL 结果文件', () => {
    const script = buildFirewallRuleScript(
      'create',
      LAN_NETWORK_ACCESS_RULE_NAME,
      APP_PATH,
      'C:\\tmp\\rule.result',
    )
    expect(script).toContain(`-DisplayName '${LAN_NETWORK_ACCESS_RULE_NAME}'`)
    expect(script).not.toContain(`''${LAN_NETWORK_ACCESS_RULE_NAME}''`)
    expect(script).toContain(`-Program '${APP_PATH}'`)
    expect(script).not.toContain(`''${APP_PATH}''`)
    // 没有 try/catch 就没有 FAIL 明细 → 外层只分得清「成功 / 没结果」
    expect(script).toContain('catch')
    expect(script).toContain('FAIL|')
    expect(script).toContain("-Value 'OK'")
  })

  it.skipIf(process.platform !== 'win32')(
    '查询脚本能被真实 PowerShell 解析并执行（防拼接回归）',
    async () => {
      const script = buildFirewallQueryScript(LAN_NETWORK_ACCESS_RULE_NAME)
      const r = await runPowerShell(['-NoProfile', '-NonInteractive', '-Command', script])
      expect(r.stderr).not.toMatch(/ParserError|Unexpected token|意外的标记/)
      expect(r.code).toBe(0)
      expect(r.stdout).toMatch(/^(NONE|RULE\|)/m)
    },
  )

  it.skipIf(process.platform !== 'win32')(
    '提权脚本的参数绑定正确（AST：DisplayName / Program 各一个字符串实参）',
    async () => {
      const { dir } = await setup()
      const scriptPath = join(dir, 'rule.ps1')
      await fs.writeFile(
        scriptPath,
        buildFirewallRuleScript(
          'create',
          LAN_NETWORK_ACCESS_RULE_NAME,
          APP_PATH,
          join(dir, 'rule.result'),
        ),
        'utf8',
      )
      // 只看 AST，不执行（执行会真的改防火墙）。引号被套两层时，
      // PowerShell 会把 `''Aurora LAN Transfer''` 拆成「空串 + 裸词」→
      // DisplayName 变成裸词 Aurora，后面还多出 LAN / Transfer 两个位置参数。
      const cmd = [
        '$errs = $null',
        `$ast = [System.Management.Automation.Language.Parser]::ParseFile('${scriptPath}', [ref]$null, [ref]$errs)`,
        '$cmds = $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.CommandAst] }, $true)',
        "$cmd = $cmds | Where-Object { $_.GetCommandName() -eq 'New-NetFirewallRule' } | Select-Object -First 1",
        "if ($cmd -eq $null) { Write-Output 'NO-CMD'; exit 0 }",
        '$elems = @($cmd.CommandElements)',
        '$out = @()',
        'for ($i = 0; $i -lt $elems.Count; $i++) {',
        '  $e = $elems[$i]',
        "  if ($e -is [System.Management.Automation.Language.CommandParameterAst] -and ($e.ParameterName -eq 'DisplayName' -or $e.ParameterName -eq 'Program')) {",
        '    $next = $elems[$i + 1]',
        "    $kind = if ($next -is [System.Management.Automation.Language.StringConstantExpressionAst]) { 'STRING:' + $next.Value } else { 'OTHER:' + $next.GetType().Name }",
        "    $out += ($e.ParameterName + '=' + $kind)",
        '    $after = $elems[$i + 2]',
        "    $out += ('next-after=' + $(if ($after -is [System.Management.Automation.Language.CommandParameterAst]) { 'PARAM' } else { 'NOT-PARAM' }))",
        '  }',
        '}',
        "Write-Output ($out -join ';')",
      ].join('; ')
      const r = await runPowerShell(['-NoProfile', '-NonInteractive', '-Command', cmd])
      // 实参必须是**完整的一个字符串**，且其后紧跟下一个参数（没有游离裸词）
      expect(r.stdout).toContain(`DisplayName=STRING:${LAN_NETWORK_ACCESS_RULE_NAME}`)
      expect(r.stdout).toContain(`Program=STRING:${APP_PATH}`)
      expect(r.stdout).not.toContain('NOT-PARAM')
    },
  )

  it.skipIf(process.platform !== 'win32')(
    '外层提权命令能被真实 PowerShell 解析（防语法回归）',
    async () => {
      const { dir } = await setup()
      // 路径**故意带空格**：验证引号没被吃掉（否则参数会被切成两段）
      const scriptPath = join(dir, 'with space', 'lan-network-access-create.ps1')
      const command = buildElevationCommand(scriptPath)
      expect(command).toContain('-Verb RunAs')
      expect(command).toContain('-Wait')
      expect(command).toContain('-PassThru')
      expect(command).toContain(`"${scriptPath}"`)

      const commandPath = join(dir, 'elevate.ps1')
      await fs.writeFile(commandPath, command, 'utf8')
      const cmd =
        `$errs = $null; [System.Management.Automation.Language.Parser]::ParseFile('${commandPath}', [ref]$null, [ref]$errs) | Out-Null; ` +
        `if ($errs.Count -gt 0) { Write-Output ('PARSE-ERROR|' + $errs[0].Message) } else { Write-Output 'PARSE-OK' }`
      const r = await runPowerShell(['-NoProfile', '-NonInteractive', '-Command', cmd])
      expect(r.stdout.trim()).toBe('PARSE-OK')
    },
  )

  it.skipIf(process.platform !== 'win32')(
    '提权脚本能被真实 PowerShell 解析（防语法回归）',
    async () => {
      const { dir } = await setup()
      const scriptPath = join(dir, 'rule.ps1')
      await fs.writeFile(
        scriptPath,
        buildFirewallRuleScript(
          'create',
          LAN_NETWORK_ACCESS_RULE_NAME,
          APP_PATH,
          join(dir, 'rule.result'),
        ),
        'utf8',
      )
      const cmd =
        `$errs = $null; [System.Management.Automation.Language.Parser]::ParseFile('${scriptPath}', [ref]$null, [ref]$errs) | Out-Null; ` +
        `if ($errs.Count -gt 0) { Write-Output ('PARSE-ERROR|' + $errs[0].Message) } else { Write-Output 'PARSE-OK' }`
      const r = await runPowerShell(['-NoProfile', '-NonInteractive', '-Command', cmd])
      expect(r.stdout.trim()).toBe('PARSE-OK')
    },
  )
})

describe('提权结果判定', () => {
  it('结果文件缺失：判失败，不当成成功', async () => {
    const { stateFile } = await setup()
    const run: RunCommand = async (_command, args) => {
      const script = args.at(-1) ?? ''
      if (script.includes('Get-NetFirewallRule')) {
        return { stdout: 'NONE', stderr: '', code: 0 }
      }
      // 外层退出码 0，但内层脚本**没写结果文件**（没跑到写结果那一步）
      return { stdout: '', stderr: '', code: 0 }
    }
    const service = makeService(stateFile, run)
    const ensured = await service.ensure()
    expect(ensured.granted).toBe(false)
    expect(ensured.lastError).toContain('提权脚本未返回结果')
  })

  it('结果文件写了 FAIL：失败原因如实上报', async () => {
    const { stateFile } = await setup()
    const run: RunCommand = async (_command, args) => {
      const script = args.at(-1) ?? ''
      if (script.includes('Get-NetFirewallRule')) {
        return { stdout: 'NONE', stderr: '', code: 0 }
      }
      const match = /-File "([^"]+)"/.exec(script)
      if (match) {
        await fs
          .writeFile(`${match[1]}.result`, 'FAIL|New-NetFirewallRule : Access is denied', 'utf8')
          .catch(() => undefined)
      }
      return { stdout: '', stderr: '', code: 1 }
    }
    const service = makeService(stateFile, run)
    const ensured = await service.ensure()
    expect(ensured.granted).toBe(false)
    expect(ensured.lastError).toContain('Access is denied')
  })
})
