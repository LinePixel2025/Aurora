/**
 * 局域网入站放行（Windows 防火墙，docs/12 §7）。
 *
 * 局域网直传监听的是**随机端口**（`server.listen(0, '0.0.0.0')`），
 * 端口不可预测，防火墙只能**按程序**放行 —— 而 Windows 默认拦入站。
 * 本模块在应用启动时自动申请一次（缺规则时弹 UAC），授权成功后靠规则本身记住，
 * 不再打扰用户；用户可在设置页撤销。
 *
 * 规则口径（**只在这里写死，别处不复述**）：
 * - 只放行**本程序**（program = 当前 exe 绝对路径）；
 * - 只放行 **TCP 入站**；
 * - 只放行**专用 / 域网络**（Private,Domain）—— 公共网络不放行；
 * - 只放行**本地子网**来源（RemoteAddress LocalSubnet）。
 *
 * 两条关键工程细节：
 * 1. **不能只看规则名是否存在**：重装 / 换安装目录会让 exe 路径漂移，
 *    一条指向旧 exe 的规则挡不住当前进程 —— 必须比对 program 路径。
 * 2. **不能解析本地化文本**：`Get-NetFirewallRule` 的输出在中文系统上是中文，
 *    所以只读**不变量属性**（Enabled / Direction / Action / Program）。
 *
 * 本文件不 import Electron；命令执行可注入，便于单测。
 */
import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Logger } from '@aurora/shared'

/** 规则名：ASCII 固定串（写进提权脚本时避免编码歧义）。 */
export const LAN_NETWORK_ACCESS_RULE_NAME = 'Aurora LAN Transfer'

export interface LanNetworkAccessStatus {
  /** 当前系统是否支持（仅 Windows） */
  supported: boolean
  /** 规则已存在、已启用、且指向当前程序 */
  granted: boolean
  ruleName: string
  /** 用户在设置页撤销过：撤销后不再自动申请 */
  optedOut: boolean
  /** 最近一次失败原因（无则省略） */
  lastError?: string
  checkedAt: string
}

export interface RunCommandResult {
  stdout: string
  stderr: string
  code: number
}

export type RunCommand = (command: string, args: string[]) => Promise<RunCommandResult>

export interface LanNetworkAccessOptions {
  logger: Logger
  /** 撤销标记文件（主进程传 `<userData>/lan-network-access.json`） */
  stateFile: string
  ruleName?: string
  /** 当前程序路径（主进程传 `process.execPath`） */
  appPath: string
  /** 提权脚本落盘目录（默认与 stateFile 同目录） */
  scriptDir?: string
  /** 平台判定（默认 `process.platform`，单测可注入） */
  platform?: string
  /** 命令执行（单测注入假实现） */
  run?: RunCommand
}

interface FirewallRuleInfo {
  enabled: boolean
  direction: string
  action: string
  program: string
}

/** 默认命令执行：`execFile` 不经 shell，参数以数组传递（不拼命令字符串）。 */
const defaultRun: RunCommand = (command, args) =>
  new Promise((resolve) => {
    execFile(
      command,
      args,
      { encoding: 'utf8', windowsHide: true, timeout: 120_000, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => {
        const code =
          error === null
            ? 0
            : typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === 'number'
              ? (error as NodeJS.ErrnoException & { code: number }).code
              : 1
        resolve({ stdout: String(stdout), stderr: String(stderr), code })
      },
    )
  })

export class LanNetworkAccess {
  private readonly logger: Logger
  private readonly stateFile: string
  private readonly scriptDir: string
  private readonly ruleName: string
  private readonly appPath: string
  private readonly supported: boolean
  private readonly run: RunCommand
  /** 本次运行是否已经试过提权（用户拒绝后不反复弹） */
  private elevationAttempted = false
  private lastError: string | undefined
  private ensuring: Promise<LanNetworkAccessStatus> | undefined

  constructor(options: LanNetworkAccessOptions) {
    this.logger = options.logger
    this.stateFile = options.stateFile
    this.scriptDir = options.scriptDir ?? dirname(options.stateFile)
    this.ruleName = options.ruleName ?? LAN_NETWORK_ACCESS_RULE_NAME
    this.appPath = options.appPath
    this.supported = (options.platform ?? process.platform) === 'win32'
    this.run = options.run ?? defaultRun
  }

  /** 只读查询现状（不弹 UAC）。 */
  async status(): Promise<LanNetworkAccessStatus> {
    const optedOut = await this.readOptOut()
    if (!this.supported) return this.buildStatus(undefined, optedOut)
    const query = await this.queryRule()
    if (!query.ok) {
      this.lastError = query.error
      return this.buildStatus(undefined, optedOut)
    }
    return this.buildStatus(query.rule, optedOut)
  }

  /** 由**已查到的**规则拼状态：避免同一次流程里重复起 powershell 进程。 */
  private buildStatus(
    rule: FirewallRuleInfo | undefined,
    optedOut: boolean,
  ): LanNetworkAccessStatus {
    return {
      supported: this.supported,
      granted: rule !== undefined && this.ruleMatches(rule),
      ruleName: this.ruleName,
      optedOut,
      checkedAt: new Date().toISOString(),
      ...(this.lastError === undefined ? {} : { lastError: this.lastError }),
    }
  }

  /**
   * 申请放行（幂等：规则已存在且指向当前程序就直接返回，**不弹 UAC**）。
   *
   * `userInitiated` 为 true 时（设置页「重新申请」）：
   * - 不受付权次数限制 —— 用户明确点了按钮，就该再试一次；
   * - **清掉撤销标记** —— 不清的话 `runEnsure` 会因 optedOut 直接返回，
   *   「重新申请」就成了永远点不动的空按钮。
   */
  async ensure(options: { userInitiated?: boolean } = {}): Promise<LanNetworkAccessStatus> {
    const userInitiated = options.userInitiated === true
    if (userInitiated) {
      this.elevationAttempted = false
      if (await this.readOptOut()) await this.writeOptOut(false)
    }
    if (this.ensuring !== undefined) return this.ensuring
    this.ensuring = this.runEnsure(userInitiated).finally(() => {
      this.ensuring = undefined
    })
    return this.ensuring
  }

  /**
   * 撤销放行：提权删规则 + 写下撤销标记（此后不再自动申请）。
   *
   * 删除规则失败**不**当作撤销失败：用户点了撤销，意图是「别再自动申请」，
   * 标记写下去就已经达成意图；残留规则由卸载清理兜底。
   */
  async revoke(): Promise<LanNetworkAccessStatus> {
    if (!this.supported) {
      await this.writeOptOut(true)
      return this.status()
    }
    const outcome = await this.elevate('revoke')
    if (!outcome.ok) {
      this.logger.warn('撤销局域网放行失败', { error: outcome.detail })
    }
    await this.writeOptOut(true)
    this.lastError = outcome.ok ? undefined : outcome.detail
    return this.status()
  }

  private async runEnsure(userInitiated: boolean): Promise<LanNetworkAccessStatus> {
    if (!this.supported) return this.status()
    const optedOut = await this.readOptOut()
    if (optedOut) {
      // 用户撤销过：不自动申请（设置页点「重新申请」会先清掉标记）
      const query = await this.queryRule()
      return this.buildStatus(query.ok ? query.rule : undefined, true)
    }
    const query = await this.queryRule()
    if (!query.ok) {
      // 查询失败 ≠ 规则不存在。不能据此断定「缺规则」去弹 UAC ——
      // 否则每次启动都会弹一次（策略拦住 / cmdlet 缺失 / 脚本异常都会走到这里）。
      this.lastError = query.error
      if (!userInitiated) {
        this.logger.warn('防火墙规则查询失败，已跳过自动放行申请', { error: query.error })
        return this.buildStatus(undefined, false)
      }
      // 用户显式发起：照做。用 recreate（先删后建）—— 查不到规则就不知道
      // 有没有同名规则，直接 create 可能留下两条。
      return await this.applyRule('recreate', undefined)
    }
    const rule = query.rule
    if (rule !== undefined && this.ruleMatches(rule)) {
      this.lastError = undefined
      return this.buildStatus(rule, false)
    }
    if (this.elevationAttempted && !userInitiated) {
      // 本次运行已经试过一次且没成功：不反复弹 UAC
      return this.buildStatus(rule, false)
    }
    this.elevationAttempted = true
    // 规则指向**别的** exe（重装 / 换安装目录）时先删旧规则再建新的：
    // 旧规则挡不住当前进程，留着只是误导。
    return await this.applyRule(rule === undefined ? 'create' : 'recreate', rule)
  }

  /** 提权建规则 → 复查确认 → 返回状态。 */
  private async applyRule(
    action: 'create' | 'recreate',
    previous: FirewallRuleInfo | undefined,
  ): Promise<LanNetworkAccessStatus> {
    const outcome = await this.elevate(action)
    if (!outcome.ok) {
      this.lastError = outcome.detail
      this.logger.warn('局域网入站放行申请失败', { error: outcome.detail })
      return this.buildStatus(previous, false)
    }
    // 提权后**重新查询确认**（存在性 + 程序路径一致）：不靠子进程退出码判成功
    const confirmed = await this.queryRule()
    if (!confirmed.ok || confirmed.rule === undefined || !this.ruleMatches(confirmed.rule)) {
      this.lastError = '防火墙规则未生效，请稍后重试'
      this.logger.warn('局域网入站放行未生效', { rule: confirmed })
      return this.buildStatus(confirmed.ok ? confirmed.rule : undefined, false)
    }
    this.lastError = undefined
    this.logger.info('局域网入站放行已就绪', { ruleName: this.ruleName })
    return this.buildStatus(confirmed.rule, false)
  }

  /** 规则是否「真的放行了当前程序」：启用 + 入站 + 允许 + 指向本 exe。 */
  private ruleMatches(rule: FirewallRuleInfo): boolean {
    if (!rule.enabled) return false
    if (rule.direction.toLowerCase() !== 'inbound') return false
    if (rule.action.toLowerCase() !== 'allow') return false
    return samePath(rule.program, this.appPath)
  }

  /**
   * 查询规则（只读，不需要管理员）。
   *
   * **「查询失败」与「规则不存在」必须分得开**：查询失败若被当成「没有规则」，
   * 每次启动都会去申请 → 反复弹 UAC。所以失败单独报出来，
   * 自动申请路径也因此停手 —— 只在能确定规则缺失时才自动提权。
   */
  private async queryRule(): Promise<
    { ok: true; rule?: FirewallRuleInfo } | { ok: false; error: string }
  > {
    const script = buildFirewallQueryScript(this.ruleName)
    const result = await this.run('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      script,
    ])
    if (result.code !== 0) {
      const detail =
        result.stderr.trim() === '' ? `退出码 ${result.code}` : result.stderr.trim().slice(0, 200)
      return { ok: false, error: `防火墙规则查询失败：${detail}` }
    }
    const parsed: FirewallRuleInfo[] = []
    for (const line of result.stdout.split(/\r?\n/)) {
      const text = line.trim()
      if (!text.startsWith('RULE|')) continue
      const parts = text.split('|')
      if (parts.length < 5) continue
      parsed.push({
        enabled: parts[1]?.trim().toLowerCase() === 'true',
        direction: parts[2]?.trim() ?? '',
        action: parts[3]?.trim() ?? '',
        program: parts[4]?.trim() ?? '',
      })
    }
    if (parsed.length === 0) return { ok: true }
    // 同名规则可能不止一条（重装残留 / 用户手工建过）：**优先认指向当前程序的那条**。
    // 只取第一条的话，「已有一条可用规则」会被误判成未放行 → 白弹一次 UAC。
    return { ok: true, rule: parsed.find((rule) => this.ruleMatches(rule)) ?? parsed[0] }
  }

  /**
   * 提权执行规则脚本。
   *
   * 脚本**落盘再执行**，避免嵌套引号地狱；执行完删除脚本。
   * 提权用 `Start-Process -Verb RunAs`（UAC 取消会抛错 → 非零退出码）。
   */
  private async elevate(
    action: 'create' | 'revoke' | 'recreate',
  ): Promise<{ ok: boolean; detail: string }> {
    const scriptPath = join(this.scriptDir, `lan-network-access-${action}.ps1`)
    const resultPath = `${scriptPath}.result`
    const script = this.buildScript(action, resultPath)
    try {
      await fs.mkdir(this.scriptDir, { recursive: true })
      await fs.writeFile(scriptPath, script, 'utf8')
      await fs.rm(resultPath, { force: true }).catch(() => undefined)
    } catch (error) {
      return { ok: false, detail: `提权脚本写入失败：${String(error)}` }
    }
    try {
      // 外层只做「拉起一个提权的 PowerShell」；脚本路径带空格也要正确传参，
      // 因此用引号包住（Windows 命令行解析规则：双引号内的空格不切分参数）。
      const command = buildElevationCommand(scriptPath)
      const result = await this.run('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        command,
      ])
      // **结果文件是唯一权威凭据**：先看它，退出码只用来兜底。
      // 缺结果文件 = 内层脚本没走到写结果那一步（没授权 / 脚本异常 / 进程被杀）→ 判失败。
      const inner = await this.readResultFile(resultPath)
      const firstLine = inner?.split(/\r?\n/)[0]?.trim() ?? ''
      if (firstLine.startsWith('FAIL')) {
        const reason = firstLine.replace(/^FAIL\|?/, '').trim()
        return { ok: false, detail: reason === '' ? '提权脚本执行失败' : reason }
      }
      if (firstLine === 'OK') {
        return { ok: true, detail: '' }
      }
      if (result.code !== 0) {
        return { ok: false, detail: this.describeElevationFailure(result.stderr) }
      }
      return { ok: false, detail: '提权脚本未返回结果，可能未获得管理员授权' }
    } catch (error) {
      return { ok: false, detail: `提权失败：${String(error)}` }
    } finally {
      await fs.rm(scriptPath, { force: true }).catch(() => undefined)
      await fs.rm(resultPath, { force: true }).catch(() => undefined)
    }
  }

  /** 生成提权脚本正文：只有规则定义 + 程序路径，**没有任何凭据**。 */
  private buildScript(action: 'create' | 'revoke' | 'recreate', resultPath: string): string {
    return buildFirewallRuleScript(action, this.ruleName, this.appPath, resultPath)
  }

  /** 提权失败的文案：UAC 取消与其它失败要分得开（但不解析本地化文本做判定）。 */
  private describeElevationFailure(stderr: string): string {
    const text = stderr.toLowerCase()
    if (text.includes('cancel') || stderr.includes('取消')) {
      return '用户取消了授权，防火墙规则未创建'
    }
    const detail = stderr
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== '')
      .pop()
      ?.slice(0, 200)
    return detail === undefined
      ? '未能获得管理员授权，防火墙规则未创建'
      : `未能获得管理员授权：${detail}`
  }

  /** 读提权脚本的结果文件（UTF-8 BOM 要剥掉）。 */
  private async readResultFile(path: string): Promise<string | undefined> {
    try {
      const raw = await fs.readFile(path, 'utf8')
      return raw.replace(/^\uFEFF/, '').trim()
    } catch {
      return undefined
    }
  }

  private async readOptOut(): Promise<boolean> {
    try {
      const raw = await fs.readFile(this.stateFile, 'utf8')
      const parsed = JSON.parse(raw) as unknown
      if (typeof parsed !== 'object' || parsed === null) return false
      return (parsed as Record<string, unknown>)['optedOut'] === true
    } catch {
      return false
    }
  }

  private async writeOptOut(value: boolean): Promise<void> {
    try {
      await fs.mkdir(dirname(this.stateFile), { recursive: true })
      const temp = `${this.stateFile}.tmp`
      await fs.writeFile(temp, JSON.stringify({ optedOut: value }, null, 2), 'utf8')
      await fs.rename(temp, this.stateFile)
    } catch (error) {
      this.logger.warn('局域网放行状态写入失败', { error: String(error) })
    }
  }
}

/**
 * 外层提权命令：只负责拉起一个**提权的** PowerShell 跑落盘脚本。
 *
 * 脚本路径带空格也要正确传参 → 用双引号包住（Windows 命令行解析：双引号内的空格不切分参数）。
 * `-Wait` 只等结束、**不把子进程退出码带出来** → 加 `-PassThru` 取回并回传，
 * 好在结果文件缺失时还能分辨「授权被拒」和「脚本自己失败」。
 */
export function buildElevationCommand(scriptPath: string): string {
  const innerArgs = `-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${scriptPath}"`
  return [
    "$ErrorActionPreference = 'Stop'",
    `$proc = Start-Process -FilePath 'powershell.exe' -ArgumentList '${innerArgs.replace(/'/g, "''")}' -Verb RunAs -Wait -PassThru`,
    'if ($proc) { $proc.WaitForExit(); exit $proc.ExitCode }',
  ].join('; ')
}

/**
 * 规则查询脚本（只读，不需要管理员）。
 *
 * **必须换行拼接**：`@(...)` 后面直接跟 `if` 写在同一行会解析失败
 * （PowerShell：意外的标记"if"）→ 查询永远失败 → 规则永远被判成「不存在」
 * → 每次启动都弹一次 UAC。
 */
export function buildFirewallQueryScript(ruleName: string): string {
  return [
    `$rules = @(Get-NetFirewallRule -DisplayName '${psLiteral(ruleName)}' -ErrorAction SilentlyContinue)`,
    "if ($rules.Count -eq 0) { Write-Output 'NONE' }",
    'else { foreach ($r in $rules) {',
    '  $f = $r | Get-NetFirewallApplicationFilter',
    "  Write-Output ('RULE|' + $r.Enabled + '|' + $r.Direction + '|' + $r.Action + '|' + $f.Program)",
    '} }',
  ].join('\r\n')
}

/**
 * 提权脚本正文：改防火墙规则 + 写结果文件。
 *
 * **必须有 try/catch**：内层脚本失败时结果文件会缺失，外面只剩一句「没结果」，
 * 说不清是哪一步坏的 —— 而结果文件是提权成功与否的**唯一权威凭据**
 *（`Start-Process -Wait` 不传递子进程退出码）。
 */
export function buildFirewallRuleScript(
  action: 'create' | 'revoke' | 'recreate',
  ruleName: string,
  appPath: string,
  resultPath: string,
): string {
  const lines: string[] = ["$ErrorActionPreference = 'Stop'", 'try {']
  if (action === 'revoke') {
    lines.push(
      `Get-NetFirewallRule -DisplayName '${psLiteral(ruleName)}' -ErrorAction SilentlyContinue | Remove-NetFirewallRule`,
    )
  } else {
    if (action === 'recreate') {
      lines.push(
        `Get-NetFirewallRule -DisplayName '${psLiteral(ruleName)}' -ErrorAction SilentlyContinue | Remove-NetFirewallRule`,
      )
    }
    lines.push(
      `New-NetFirewallRule -DisplayName '${psLiteral(ruleName)}' -Direction Inbound -Action Allow -Protocol TCP -Program '${psLiteral(appPath)}' -Profile Private,Domain -RemoteAddress LocalSubnet -Enabled True | Out-Null`,
    )
  }
  lines.push(`Set-Content -LiteralPath '${psLiteral(resultPath)}' -Value 'OK' -Encoding UTF8`)
  lines.push('} catch {')
  lines.push('  $msg = [string]$_.Exception.Message')
  lines.push(
    `  Set-Content -LiteralPath '${psLiteral(resultPath)}' -Value ('FAIL|' + $msg) -Encoding UTF8`,
  )
  lines.push('  exit 1')
  lines.push('}')
  return lines.join('\r\n')
}

/**
 * PowerShell 单引号字符串的**内容**（不含外层引号）：内部单引号要写两遍。
 *
 * 调用处自己写外层引号：`'${psLiteral(x)}'`。
 * 若这里再自带引号，模板里再套一层就会变成 `''Aurora LAN Transfer''` ——
 * PowerShell 把它拆成「空串 + 裸词」，报「不能绑定 DisplayName，因为它是空字符串」，
 * 规则会被误判成**不存在**（然后每次启动都去弹 UAC）。
 */
function psLiteral(value: string): string {
  return value.replace(/'/g, "''")
}

/** 路径比较：分隔符归一 + 去尾分隔符 + 大小写不敏感（Windows 语义）。 */
export function samePath(left: string, right: string): boolean {
  return normalizePath(left) === normalizePath(right)
}

function normalizePath(value: string): string {
  const trimmed = value.trim().replace(/^"|"$/g, '')
  const unified = trimmed.replace(/\//g, '\\').replace(/\\+$/, '')
  return unified.toLowerCase()
}
