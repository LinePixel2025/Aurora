#!/usr/bin/env node
/**
 * T01.6 开发态与安装态隔离端点真实 Electron 探针（离线，不发起任何模型请求）。
 *
 * 用法：
 *   node scripts/verify-sandbox-endpoints.mjs --mode dev --out <报告.json>
 *   node scripts/verify-sandbox-endpoints.mjs --exe <win-unpacked/Aurora.exe> --out <报告.json>
 *
 * 覆盖三组独立 userData 的 Electron 实例：
 *  1. 受限未开：驱动探针完成后 available=true、runCommandExposed=false、页面 ready-idle；
 *  2. 受限已开 + 驱动可用：runCommandExposed=true、页面 ready-active；外部强杀 broker 后
 *     驱动失活、runCommandExposed=false、页面自动变为 unavailable-active（回退零自动降级），
 *     且本次新建的 AppContainer profile 被清理、残留 subst 映射为零；
 *  3. 受限已开 + 驱动停用（AURORA_SANDBOX_DISABLE=1）：available=false、runCommandExposed=false、
 *     页面 unavailable-active 且文案明确拒绝。
 */
import { spawn, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const args = process.argv.slice(2)
const argOf = (flag) => {
  const i = args.indexOf(flag)
  return i >= 0 ? args[i + 1] : undefined
}
const mode = argOf('--mode') === 'dev' ? 'dev' : 'installed'
const exePath = argOf('--exe')
const outPath = argOf('--out') ?? path.join(os.tmpdir(), `aurora-sandbox-${mode}-report.json`)
if (mode === 'installed' && (!exePath || !fs.existsSync(exePath))) {
  console.error('Missing or non-existent --exe for installed probe')
  process.exit(2)
}

const electronExe =
  mode === 'dev'
    ? path.resolve('apps/desktop/node_modules/electron/dist/electron.exe')
    : path.resolve(exePath)
const desktopDir = path.resolve('apps/desktop')
const delay = (ms) => new Promise((r) => setTimeout(r, ms))

function samePath(a, b) {
  const norm = (p) =>
    path
      .resolve(p)
      .replace(/[\\/]+$/, '')
      .toLowerCase()
  const na = norm(a)
  const nb = norm(b)
  return na === nb || na.startsWith(nb + path.sep)
}

function listSbxProfiles() {
  const out = execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-Command',
      "Get-ChildItem 'Registry::HKEY_CURRENT_USER\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppContainer\\Mappings' -ErrorAction SilentlyContinue | ForEach-Object { $m = (Get-ItemProperty -LiteralPath $_.PSPath -ErrorAction SilentlyContinue).Moniker; if ($m -like 'aurora.sbx.*') { \"$($_.PSChildName)|$m\" } }",
    ],
    { encoding: 'utf8' },
  )
  return out
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
}

function cleanupNewProfiles(beforeSet) {
  const extra = listSbxProfiles().filter((line) => !beforeSet.has(line))
  for (const line of extra) {
    const [sid] = line.split('|')
    if (!/^S-1-15-2-[0-9-]+$/.test(sid)) continue
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class P { [DllImport("userenv.dll", CharSet=CharSet.Unicode)] public static extern int DeleteAppContainerProfile(string name); }'; [P]::DeleteAppContainerProfile((Get-ItemProperty -LiteralPath 'Registry::HKEY_CURRENT_USER\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppContainer\\Mappings\\${sid}').Moniker) | Out-Null`,
      ],
      { stdio: 'ignore' },
    )
  }
  return extra.length
}

function findBrokerPids(userData) {
  const escaped = userData.replace(/'/g, "''")
  const script = `Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.CommandLine -like '*${escaped}*sandbox-broker.ps1*' } | Select-Object -ExpandProperty ProcessId`
  const out = execFileSync('powershell.exe', ['-NoProfile', '-Command', script], {
    encoding: 'utf8',
  })
  return out
    .split(/\r?\n/)
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 0)
}

async function cdpConnect(wsUrl) {
  const ws = new WebSocket(wsUrl)
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true })
    ws.addEventListener('error', reject, { once: true })
  })
  let seq = 0
  const pending = new Map()
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString())
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) reject(new Error(JSON.stringify(msg.error)))
      else resolve(msg.result)
    }
  })
  const call = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++seq
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })
  const evaluate = async (expression) => {
    const res = await call('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })
    if (res.exceptionDetails) {
      throw new Error('Page eval failed: ' + JSON.stringify(res.exceptionDetails).slice(0, 400))
    }
    return res.result.value
  }
  return { call, evaluate, close: () => ws.close() }
}

async function listPages(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`)
  return (await res.json()).filter((t) => t.type === 'page' && t.webSocketDebuggerUrl)
}

function expectedDom(ci) {
  const driverReady = ci.available === true
  const restricted = ci.restricted === true
  if (restricted && driverReady) return ['ready-active', '私有副本']
  if (restricted) return ['unavailable-active', '保持拒绝']
  if (driverReady) return ['ready-idle', '未自动启用']
  return ['unavailable-idle', '未就绪']
}

async function readDom(client) {
  return client.evaluate(`(async () => {
    const el = document.querySelector('[data-field="command.isolation"]')
    if (!el) return null
    const info = await window.aurora.app.getInfo()
    const ci = info && info.ok ? info.value.commandIsolation : null
    const r = el.getBoundingClientRect()
    return { state: el.getAttribute('data-isolation-state'), text: el.textContent || '', ci,
      width: r.width, height: r.height }
  })()`)
}

async function waitFor(label, fn, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      const value = await fn()
      if (value) return value
    } catch {
      // 轮询期间页面可能正在导航
    }
    if (Date.now() > deadline) throw new Error('Timed out waiting for ' + label)
    await delay(200)
  }
}

async function runScenario(name, extraEnv, body) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), `aurora-sbx-${name}-`))
  const beforeProfiles = new Set(listSbxProfiles())
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.AURORA_SMOKE
  delete env.AURORA_CAPTURE
  delete env.AURORA_RESTRICTED_EXECUTION
  delete env.AURORA_SANDBOX_DISABLE
  Object.assign(env, extraEnv)

  const launchArgs =
    mode === 'dev'
      ? [desktopDir, `--user-data-dir=${userData}`, '--remote-debugging-port=0', '--no-sandbox']
      : [
          `--user-data-dir=${userData}`,
          '--aurora-elevated', // 跳过出厂默认 requireAdmin 的 UAC 重拉，保持非提权普通用户测试
          '--remote-debugging-port=0',
          '--no-sandbox',
        ]
  const child = spawn(electronExe, launchArgs, {
    cwd: mode === 'dev' ? desktopDir : path.dirname(electronExe),
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.on('error', (err) => {
    stderrTail = 'spawn error: ' + err.message
  })
  let stderrTail = ''
  child.stderr.on('data', (c) => (stderrTail = (stderrTail + c.toString()).slice(-1500)))

  const result = { name, mode, ok: false, checks: {}, evidence: {} }
  let port = null
  try {
    const portFile = path.join(userData, 'DevToolsActivePort')
    await waitFor(
      'DevToolsActivePort',
      () => {
        if (!fs.existsSync(portFile)) return false
        const line = fs.readFileSync(portFile, 'utf8').split(/\r?\n/)[0]
        port = Number(line)
        return Number.isInteger(port) && port > 0
      },
      30000,
    )

    const pageTarget = await waitFor('page target', async () => (await listPages(port))[0], 30000)
    const rootClient = await cdpConnect(pageTarget.webSocketDebuggerUrl)
    const info0 = await rootClient.evaluate('window.aurora.app.getInfo()')
    if (!info0 || !info0.ok || !samePath(info0.value.userDataDir, userData)) {
      throw new Error('Refusing probe: Electron userData is not isolated: ' + JSON.stringify(info0))
    }
    result.evidence.isolatedUserData = true

    await rootClient.evaluate('window.aurora.window.show("settings")')
    const settingsTarget = await waitFor(
      'settings window target',
      async () => (await listPages(port)).find((t) => t.url.includes('/settings/index.html')),
      20000,
    )
    rootClient.close()
    const settingsClient = await cdpConnect(settingsTarget.webSocketDebuggerUrl)
    try {
      await settingsClient.call('Page.enable')
      await settingsClient.call('Page.navigate', {
        url: settingsTarget.url.split('?')[0] + '?page=advanced',
      })
      await waitFor(
        'command.isolation element',
        async () => {
          const dom = await readDom(settingsClient)
          return dom && dom.ci ? dom : false
        },
        20000,
      )
      await body({ client: settingsClient, userData, result })
    } finally {
      settingsClient.close()
    }
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error)
    result.evidence.stderrTail = stderrTail.slice(-600)
  } finally {
    try {
      execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    } catch {
      // 已退出
    }
    await delay(600)
    const cleanedProfiles = cleanupNewProfiles(beforeProfiles)
    result.evidence.cleanedProfiles = cleanedProfiles
    const substLines = execFileSync('subst', { encoding: 'utf8' })
      .split(/\r?\n/)
      .filter((l) => l.toLowerCase().includes(userData.toLowerCase()))
    result.evidence.substLinesForScenario = substLines
    result.evidence.substClean = substLines.length === 0
    try {
      fs.rmSync(userData, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 })
    } catch {
      // 清理失败记录但不掩盖断言
    }
    result.checks.substClean = result.evidence.substClean === true
    result.ok =
      result.error === undefined &&
      Object.keys(result.checks).length > 0 &&
      Object.values(result.checks).every((v) => v === true)
  }
  return result
}

const scenarios = []

scenarios.push(
  await runScenario('restricted-idle', {}, async ({ client, result }) => {
    const dom = await waitFor(
      'idle ready dom',
      async () => {
        const d = await readDom(client)
        return d && d.ci && d.ci.available === true && d.state === 'ready-idle' ? d : false
      },
      40000,
    )
    const [expectedState, keyword] = expectedDom(dom.ci)
    result.evidence.idle = {
      state: dom.state,
      ci: dom.ci,
      width: Math.round(dom.width),
      height: Math.round(dom.height),
    }
    result.checks.idleRestrictedFalse = dom.ci.restricted === false
    result.checks.idleNotExposed = dom.ci.runCommandExposed === false
    result.checks.idleDomState = dom.state === expectedState
    result.checks.idleDomText = dom.text.includes(keyword) && dom.text.length <= 45
    result.checks.idleDomVisible = dom.width > 100 && dom.height > 10
  }),
)

scenarios.push(
  await runScenario(
    'restricted-active',
    { AURORA_RESTRICTED_EXECUTION: '1' },
    async ({ client, userData, result }) => {
      const dom = await waitFor(
        'active ready dom',
        async () => {
          const d = await readDom(client)
          return d && d.ci && d.ci.runCommandExposed === true && d.state === 'ready-active'
            ? d
            : false
        },
        45000,
      )
      result.evidence.active = {
        state: dom.state,
        ci: dom.ci,
        width: Math.round(dom.width),
        height: Math.round(dom.height),
      }
      result.checks.activeExposed = dom.ci.restricted === true && dom.ci.available === true
      result.checks.activeDomState = dom.state === 'ready-active' && dom.text.includes('私有副本')

      const pids = findBrokerPids(userData)
      result.evidence.killedBrokerPids = pids
      if (pids.length === 0) {
        result.checks.brokerKilled = false
        return
      }
      for (const pid of pids) {
        try {
          execFileSync('taskkill', ['/PID', String(pid), '/F'], { stdio: 'ignore' })
        } catch {
          // broker 在收到信号后已自行退出
        }
      }
      const down = await waitFor(
        'broker loss reflected in DOM',
        async () => {
          const d = await readDom(client)
          return d &&
            d.ci &&
            d.ci.available === false &&
            d.ci.runCommandExposed === false &&
            d.state === 'unavailable-active'
            ? d
            : false
        },
        15000,
      )
      result.evidence.afterBrokerKill = { state: down.state, ci: down.ci }
      result.checks.brokerKilled = true
      result.checks.refusedAfterDriverLoss =
        down.ci.available === false && down.ci.runCommandExposed === false
      result.checks.domRefusedAfterDriverLoss =
        down.state === 'unavailable-active' && down.text.includes('保持拒绝')
    },
  ),
)

scenarios.push(
  await runScenario(
    'restricted-unavailable',
    { AURORA_RESTRICTED_EXECUTION: '1', AURORA_SANDBOX_DISABLE: '1' },
    async ({ client, result }) => {
      const dom = await waitFor(
        'unavailable dom',
        async () => {
          const d = await readDom(client)
          return d && d.ci && d.state === 'unavailable-active' ? d : false
        },
        30000,
      )
      result.evidence.unavailable = { state: dom.state, ci: dom.ci }
      result.checks.unavailableNotExposed =
        dom.ci.available === false && dom.ci.runCommandExposed === false
      result.checks.unavailableDom =
        dom.state === 'unavailable-active' && dom.text.includes('保持拒绝') && dom.text.length <= 45
    },
  ),
)

const report = {
  mode,
  executable: electronExe,
  date: new Date().toISOString(),
  ok: scenarios.every((s) => s.ok),
  scenarios,
}
fs.mkdirSync(path.dirname(outPath), { recursive: true })
fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8')
console.log(
  JSON.stringify(
    {
      mode,
      ok: report.ok,
      out: outPath,
      scenarios: scenarios.map((s) => ({ name: s.name, ok: s.ok, error: s.error })),
    },
    null,
    2,
  ),
)
process.exitCode = report.ok ? 0 : 2
