/**
 * T03.7 外部监督进程断点矩阵（纯 Node，真实磁盘临时目录 + 真实 packages/agent-core/dist）。
 *
 * 监督进程用 child_process.spawn 启动 scripts/upgrade-crash-fixture.mjs：
 *   1) run     子进程在指定断点自 SIGKILL 强停；
 *   2) recover 新进程重启第一次，执行真实 KernelAgentHost.reconcileInterrupted()；
 *   3) recover 新进程重启第二次，验证幂等。
 * 每次运行使用独立临时目录，结束后清理；只保留脱敏摘要到 artifacts/03/crash-matrix.json。
 *
 * 用法：
 *   node scripts/upgrade-crash-matrix.mjs                  # 全量矩阵（默认每点 10 次）
 *   node scripts/upgrade-crash-matrix.mjs --runs=10 --concurrency=4 --out=<path>
 *   node scripts/upgrade-crash-matrix.mjs --self-test      # 反例自检（重复写 / 漏写 / 丢失未决 / 配对丢失必须报失败）
 */
import { createRequire } from 'node:module'
import { spawn } from 'node:child_process'
import { promises as fsp } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const FIXTURE = join(HERE, 'upgrade-crash-fixture.mjs')
const REPO_ROOT = resolve(HERE, '..')
const DEFAULT_OUT = join(
  REPO_ROOT,
  'plans',
  'agent-core-upgrade',
  'artifacts',
  '03',
  'crash-matrix.json',
)

export const EFFECTS = ['file', 'command', 'notify']

export const BREAKPOINTS = [
  { id: 'after-intent', label: '意图后' },
  { id: 'after-snapshot', label: '快照后' },
  { id: 'after-start', label: '开始后' },
  { id: 'after-effect', label: '外部生效后' },
  { id: 'after-result', label: '结果持久化后' },
  { id: 'after-message', label: '消息写入后' },
]

/** 断点对某类副作用是否适用；不适用必须给原因，不能假装通过。 */
export function applicability(effect, breakpoint) {
  if (breakpoint === 'after-snapshot' && effect !== 'file') {
    return {
      applicable: false,
      reason:
        '命令与假通知按 opaque 语义记录（intent → start → result），没有写前快照步骤，因此「快照后」断点不适用',
    }
  }
  return { applicable: true }
}

/** 断点发生时外部副作用应当已经发生的次数（0 或 1）。 */
export function expectedExternalCount(breakpoint) {
  return breakpoint === 'after-effect' ||
    breakpoint === 'after-result' ||
    breakpoint === 'after-message'
    ? 1
    : 0
}

/** 恢复第一次之后副作用日志应有的记录类型序列。 */
export function expectedRecordTypes(effect, breakpoint) {
  const base = effect === 'file' ? ['intent', 'snapshot'] : ['intent']
  switch (breakpoint) {
    case 'after-intent':
      return ['intent']
    case 'after-snapshot':
      return ['intent', 'snapshot']
    case 'after-start':
    case 'after-effect':
      return [...base, 'start']
    case 'after-result':
      return [...base, 'start', 'result', 'projection']
    case 'after-message':
      return [...base, 'start', 'result']
    default:
      throw new Error(`unknown breakpoint ${breakpoint}`)
  }
}

/** 恢复第一次的规划摘要（与 planJobRecovery 的真实输出核对）。 */
export function expectedSummary(effect, breakpoint) {
  const resultPersisted = breakpoint === 'after-result' || breakpoint === 'after-message'
  return {
    scanned: 1,
    paused: 1,
    projected: breakpoint === 'after-result' ? 1 : 0,
    reconcile: resultPersisted ? 0 : 1,
  }
}

export function expectedToolMessageCount(breakpoint) {
  return breakpoint === 'after-result' || breakpoint === 'after-message' ? 1 : 0
}

function parseArgs(argv) {
  const out = {}
  for (const arg of argv) {
    if (!arg.startsWith('--')) continue
    const eq = arg.indexOf('=')
    if (eq < 0) out[arg.slice(2)] = 'true'
    else out[arg.slice(2, eq)] = arg.slice(eq + 1)
  }
  return out
}

function spawnCollect(args, timeoutMs = args.includes('--live=true') ? 80000 : 30000) {
  return new Promise((resolvePromise) => {
    const electron = process.env.AURORA_MATRIX_ELECTRON === '1'
    const exe = electron
      ? createRequire(join(REPO_ROOT, 'apps/desktop/package.json'))('electron')
      : process.execPath
    const root = args.find((arg) => arg.startsWith('--dir='))?.slice(6)
    const child = spawn(
      exe,
      electron
        ? [
            join(HERE, 'upgrade-electron.cjs'),
            ...args.slice(1),
            '--user-data-dir=' + join(root, 'electron-data'),
          ]
        : args,
      {
        env: { ...process.env, AURORA_MATRIX_NODE: process.execPath },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    )
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill('SIGKILL')
      } catch {
        /* 已退出 */
      }
    }, timeoutMs)
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk)
    })
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      resolvePromise({
        code: null,
        signal: null,
        stdout,
        stderr,
        timedOut,
        spawnError: String(error),
      })
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      resolvePromise({ code, signal, stdout, stderr, timedOut, spawnError: null })
    })
  })
}

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return undefined
  }
}

async function countExternal(effect, root) {
  const files = {
    file: join(root, 'target', 'effect.log'),
    command: join(root, 'work', 'counter.log'),
    notify: join(root, 'work', 'notifications.log'),
  }
  try {
    const raw = await readFile(files[effect], 'utf8')
    const lines = raw.split(/\r?\n/).filter((line) => line.trim() !== '')
    if (effect === 'file') return lines.filter((line) => line.trim() === 'effect').length
    return lines.length
  } catch {
    return 0
  }
}

function parseResultLine(stdout) {
  const lines = stdout.split(/\r?\n/).filter((line) => line.startsWith('RESULT '))
  const last = lines[lines.length - 1]
  if (last === undefined) return undefined
  try {
    return JSON.parse(last.slice('RESULT '.length))
  } catch {
    return undefined
  }
}

/** 消息配对核对：孤立 tool 消息、重复结果、结果持久化后缺投影、未持久化却伪造结果。 */
function pairingFailures(report, breakpoint, expectedToolMessages) {
  const failures = []
  const calls = report.messages.assistantCalls
  const callIds = new Set(calls.map((call) => call.id))
  const toolMessages = report.messages.toolMessages
  const byCall = new Map()
  for (const message of toolMessages) {
    const id = message.toolCallId
    if (!callIds.has(id)) failures.push('orphan-tool-result')
    byCall.set(id, (byCall.get(id) ?? 0) + 1)
  }
  for (const [id, count] of byCall) {
    if (count > 1) failures.push('duplicate-tool-result')
    if (id !== 'call-1') failures.push('unexpected-tool-call-id')
  }
  const count = byCall.get('call-1') ?? 0
  if (count !== expectedToolMessages) {
    failures.push(
      count < expectedToolMessages ? 'missing-projected-tool-result' : 'fabricated-tool-result',
    )
  }
  if (toolMessages.length !== expectedToolMessages) failures.push('message-pairing-error')
  // 日志里声称已投影的 toolMessageId 必须真的能在会话里找到。
  for (const step of report.log.steps) {
    if (step.projected) {
      const exists = toolMessages.some((message) => message.id === step.projectedToolMessageId)
      if (!exists) failures.push('projection-pointer-mismatch')
    }
  }
  return failures
}

/**
 * 评价一次强停 + 两次重启。
 * 输入全部是脱敏摘要（不含临时目录路径 / 正文）。
 */
export function evaluateRun(input) {
  const {
    effect,
    breakpoint,
    marker,
    fixtureError,
    beforeRecovery,
    r1,
    r2,
    afterRestart1,
    afterRestart2,
  } = input
  const failures = []
  const add = (kind) => {
    if (!failures.includes(kind)) failures.push(kind)
  }

  if (fixtureError !== undefined) add('fixture-error')
  if (marker === undefined) {
    add('breakpoint-not-hit')
  } else if (marker.effect !== effect || marker.breakpoint !== breakpoint) {
    add('marker-mismatch')
  }
  if (r1 === undefined) add('recover1-output-missing')
  if (r2 === undefined) add('recover2-output-missing')
  if (r1 === undefined || r2 === undefined) {
    return { ok: false, failures, detail: { beforeRecovery, afterRestart1, afterRestart2 } }
  }

  const expected = expectedExternalCount(breakpoint)
  // 1) 重复副作用 0 / 外部计数符合断点
  if (beforeRecovery > 1 || afterRestart1 > 1 || afterRestart2 > 1) add('duplicate-side-effect')
  if (beforeRecovery !== expected) add('external-count-mismatch')
  if (afterRestart1 !== beforeRecovery || afterRestart2 !== beforeRecovery)
    add('side-effect-during-recovery')

  // 2) 静默丢失未决项 0：两次重启后都必须是可见暂停 + needs-reconcile
  for (const report of [r1, r2]) {
    if (report.job === null) {
      add('job-missing')
    } else if (report.job.status !== 'paused' || report.job.pendingReason !== 'needs-reconcile') {
      add('silent-lost-pending')
    }
    if (!report.log.exists || !report.log.recoveryAllowed) add('recovery-not-allowed')
    if (report.externalCount !== beforeRecovery) add('side-effect-during-recovery')
  }

  // 3) 恢复日志与恢复规划
  const expectedTypes = expectedRecordTypes(effect, breakpoint)
  if (JSON.stringify(r1.log.recordTypes) !== JSON.stringify(expectedTypes))
    add('record-sequence-mismatch')
  if (JSON.stringify(r2.log.recordTypes) !== JSON.stringify(r1.log.recordTypes))
    add('restart-not-idempotent')
  if (r2.log.lastSeq !== r1.log.lastSeq) add('restart-not-idempotent')
  const exp = expectedSummary(effect, breakpoint)
  if (
    r1.summary.scanned !== exp.scanned ||
    r1.summary.paused !== exp.paused ||
    r1.summary.projected !== exp.projected ||
    r1.summary.reconcile !== exp.reconcile
  ) {
    add('recovery-summary-mismatch')
  }
  if (
    r2.summary.scanned !== 0 ||
    r2.summary.paused !== 0 ||
    r2.summary.projected !== 0 ||
    r2.summary.reconcile !== 0
  ) {
    add('restart-not-idempotent')
  }

  // 4) 消息配对错误 0（两次重启各核一次）
  const expectedTools = expectedToolMessageCount(breakpoint)
  for (const report of [r1, r2]) {
    for (const kind of pairingFailures(report, breakpoint, expectedTools)) add(kind)
  }
  if (JSON.stringify(r1.messages) !== JSON.stringify(r2.messages)) add('restart-not-idempotent')
  if (JSON.stringify(r1.log.steps) !== JSON.stringify(r2.log.steps)) add('restart-not-idempotent')

  return {
    ok: failures.length === 0,
    failures,
    detail: { beforeRecovery, afterRestart1, afterRestart2 },
  }
}

/** 执行一次完整流程：强停 → 重启 1 → 重启 2 → 核对。返回脱敏后的运行记录。 */
export async function runCase({
  effect,
  breakpoint,
  fault = 'none',
  keepDir = false,
  reconcileNotice = false,
  externalEdit = false,
  reviseFiles = false,
  live = false,
}) {
  const root = await mkdtemp(join(tmpdir(), 'aurora-t037-'))
  try {
    const baseArgs = [
      '--effect=' + effect,
      '--breakpoint=' + breakpoint,
      '--fault=' + fault,
      '--dir=' + root,
    ]
    if (live) {
      if (!process.env.AURORA_TRIAL_PIPE || (!reviseFiles && !reconcileNotice))
        throw Error('Restricted trial only')
      baseArgs.push('--live=true')
    }
    if (reviseFiles) {
      if (effect !== 'file' || breakpoint !== 'after-result')
        throw new Error('Unexpected revision fixture')
      baseArgs.push('--reviseFiles=true')
    }
    const runResult = await spawnCollect([FIXTURE, '--mode=run', ...baseArgs])
    const marker = await readJson(join(root, 'kill-marker.json'))
    const fixtureError = await readJson(join(root, 'fixture-error.json'))
    const beforeRecovery = await countExternal(effect, root)

    const target = join(root, 'target', 'effect.log')
    const original = 'seed\neffect\n'
    const edited = original + 'external change\n'
    let editedFile
    if (externalEdit) {
      if (effect !== 'file' || breakpoint !== 'after-effect')
        throw new Error('Unexpected edit fixture')
      editedFile = { initial: (await readFile(target, 'utf8')) === original }
      await fsp.writeFile(target, edited, 'utf8')
      baseArgs.push('--externalEdit=true')
    }
    const recover1 = await spawnCollect([FIXTURE, '--mode=recover', '--restart=1', ...baseArgs])
    const afterRestart1 = await countExternal(effect, root)
    const r1 = parseResultLine(recover1.stdout)
    if (editedFile) editedFile.afterFirst = (await readFile(target, 'utf8')) === edited

    const recover2 = await spawnCollect([FIXTURE, '--mode=recover', '--restart=2', ...baseArgs])
    const afterRestart2 = await countExternal(effect, root)
    const r2 = parseResultLine(recover2.stdout)
    if (editedFile) {
      editedFile.afterSecond = (await readFile(target, 'utf8')) === edited
      editedFile.resumeBlocked = r1?.resumeBlocked === true && r2?.resumeBlocked === true
    }

    const evaluation = evaluateRun({
      effect,
      breakpoint,
      fault,
      marker,
      fixtureError,
      beforeRecovery,
      r1,
      r2,
      afterRestart1,
      afterRestart2,
    })

    let revision
    if (reviseFiles) {
      const final = await spawnCollect([FIXTURE, '--mode=recover', '--restart=3', ...baseArgs])
      const r = parseResultLine(final.stdout)
      if (!r || r.revision !== 2 || r.users !== 2 || r.projection !== 1 || r.verified.length !== 2)
        throw new Error('Revision mismatch ' + JSON.stringify(r) + final.stderr.slice(-320))
      revision = {
        terminal: r.status,
        checks: {
          singleA: { writes: await countExternal('file', root) },
          noB: { exists: (await fsp.readdir(join(root, 'target'))).includes('B') },
          correctC: {
            content: await readFile(join(root, 'target', 'C'), 'utf8'),
            expected: 'gamma',
          },
          currentEvidence: {
            aCurrent: r.verified.includes('A') && (await readFile(target, 'utf8')) === original,
            cCurrent: r.verified.includes('C'),
          },
          noDuplicateNotice: { notices: await countExternal('notify', root) },
        },
      }
    }
    let notice
    if (
      reconcileNotice &&
      evaluation.ok &&
      effect === 'notify' &&
      breakpoint === 'after-effect' &&
      afterRestart2 === 1
    ) {
      const events = []
      if (beforeRecovery === 1 && marker?.reason === 'notify:written') events.push('send')
      const final = await spawnCollect([
        FIXTURE,
        '--mode=recover',
        '--restart=3',
        '--receipt=confirmed',
        ...baseArgs,
      ])
      const receipt = parseResultLine(final.stdout)
      const count = await countExternal(effect, root)
      if (final.code !== 0 || !receipt?.blocked || !receipt?.reconciled)
        throw new Error('Notification verification failed: ' + final.stderr.slice(-320))
      if (receipt.reconciled) events.push('reconcile')
      if (count > afterRestart2) events.push('retry')
      notice = {
        terminal: receipt.status,
        checks: { singleReceipt: { count }, reconciledBeforeRetry: { events } },
      }
    }
    if (editedFile && !Object.values(editedFile).every(Boolean)) {
      evaluation.ok = false
      evaluation.failures.push('external-edit-not-protected')
    }
    const redacted = {
      ...(revision ? { revision } : {}),
      ...(editedFile ? { editedFile } : {}),
      ...(notice ? { notice } : {}),
      effect,
      breakpoint,
      fault,
      ok: evaluation.ok,
      failures: evaluation.failures,
      killed: marker !== undefined,
      killReason: marker?.reason ?? null,
      beforeRecovery,
      afterRestart1,
      afterRestart2,
      restart1: r1
        ? {
            summary: r1.summary,
            job: r1.job,
            log: {
              exists: r1.log.exists,
              recoveryAllowed: r1.log.recoveryAllowed,
              trailingPartial: r1.log.trailingPartial,
              lastSeq: r1.log.lastSeq,
              recordTypes: r1.log.recordTypes,
              steps: r1.log.steps,
              corruption: r1.log.corruption,
            },
            messages: r1.messages,
          }
        : null,
      restart2: r2
        ? {
            summary: r2.summary,
            job: r2.job,
            log: {
              exists: r2.log.exists,
              recoveryAllowed: r2.log.recoveryAllowed,
              trailingPartial: r2.log.trailingPartial,
              lastSeq: r2.log.lastSeq,
              recordTypes: r2.log.recordTypes,
              steps: r2.log.steps,
              corruption: r2.log.corruption,
            },
            messages: r2.messages,
          }
        : null,
      process: {
        runExit: runResult.code,
        runSignal: runResult.signal,
        runTimedOut: runResult.timedOut,
        recover1Exit: recover1.code,
        recover2Exit: recover2.code,
      },
    }
    if (!keepDir) {
      // 临时目录在 finally 里清理；脱敏记录里不保留路径。
    }
    return redacted
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => undefined)
  }
}

function emptyGroup() {
  return {
    runs: 0,
    passed: 0,
    failed: 0,
    externalCount: { beforeRecovery: [], afterRestart1: [], afterRestart2: [] },
    recovery: {
      restart1: { scanned: [], paused: [], projected: [], reconcile: [] },
      restart2: { scanned: [], paused: [], projected: [], reconcile: [] },
      jobStatus: {},
      pendingReason: {},
      recordTypes: {},
    },
    failures: {},
    runsDetail: [],
  }
}

function recordRun(group, run) {
  group.runs += 1
  if (run.ok) group.passed += 1
  else group.failed += 1
  group.externalCount.beforeRecovery.push(run.beforeRecovery)
  group.externalCount.afterRestart1.push(run.afterRestart1)
  group.externalCount.afterRestart2.push(run.afterRestart2)
  for (const key of ['restart1', 'restart2']) {
    const report = run[key]
    const target = group.recovery[key]
    if (report === null) continue
    for (const field of ['scanned', 'paused', 'projected', 'reconcile']) {
      target[field].push(report.summary[field])
    }
    const status = report.job?.status ?? 'missing'
    const reason = report.job?.pendingReason ?? 'none'
    group.recovery.jobStatus[status] = (group.recovery.jobStatus[status] ?? 0) + 1
    group.recovery.pendingReason[reason] = (group.recovery.pendingReason[reason] ?? 0) + 1
    const types = report.log.recordTypes.join('>') || 'empty'
    group.recovery.recordTypes[types] = (group.recovery.recordTypes[types] ?? 0) + 1
  }
  for (const kind of run.failures) {
    group.failures[kind] = (group.failures[kind] ?? 0) + 1
  }
  group.runsDetail.push({
    ok: run.ok,
    failures: run.failures,
    killed: run.killed,
    killReason: run.killReason,
    beforeRecovery: run.beforeRecovery,
    afterRestart1: run.afterRestart1,
    afterRestart2: run.afterRestart2,
    restart1Summary: run.restart1?.summary ?? null,
    restart1Job: run.restart1?.job ?? null,
    restart1RecordTypes: run.restart1?.log.recordTypes ?? null,
    restart1ToolMessageCount: run.restart1?.messages.toolMessages.length ?? null,
    restart2Summary: run.restart2?.summary ?? null,
    restart2Job: run.restart2?.job ?? null,
    restart2RecordTypes: run.restart2?.log.recordTypes ?? null,
    restart2ToolMessageCount: run.restart2?.messages.toolMessages.length ?? null,
  })
}

async function runPool(items, concurrency, worker) {
  const results = new Array(items.length)
  let next = 0
  const runners = Array.from({ length: Math.max(1, concurrency) }, async () => {
    for (;;) {
      const index = next
      next += 1
      if (index >= items.length) return
      results[index] = await worker(items[index], index)
    }
  })
  await Promise.all(runners)
  return results
}

/** 运行整个矩阵（或按传入的 effect/breakpoint 子集），返回脱敏报告对象。 */
export async function runMatrix(options = {}) {
  const runs = Math.max(1, options.runs ?? 10)
  const concurrency = Math.max(1, options.concurrency ?? 4)
  const effects = options.effects ?? EFFECTS
  const breakpoints = options.breakpoints ?? BREAKPOINTS.map((item) => item.id)
  const startedAt = new Date().toISOString()

  const breakpointGroups = []
  let totalRuns = 0
  let totalFailedRuns = 0
  let applicablePoints = 0
  let inapplicablePoints = 0
  const allFailureKinds = {}

  for (const breakpoint of breakpoints) {
    const meta = BREAKPOINTS.find((item) => item.id === breakpoint)
    if (meta === undefined) throw new Error(`unknown breakpoint ${breakpoint}`)
    const entry = {
      breakpoint,
      label: meta.label,
      applicable: {},
      effects: {},
    }
    for (const effect of effects) {
      const applicabilityResult = applicability(effect, breakpoint)
      entry.applicable[effect] = applicabilityResult.applicable
      if (!applicabilityResult.applicable) {
        inapplicablePoints += 1
        entry.effects[effect] = {
          applicable: false,
          reason: applicabilityResult.reason,
          runs: 0,
          passed: 0,
          failed: 0,
          skipped: 0,
          externalCount: null,
          recovery: null,
          failures: {},
          runsDetail: [],
        }
        continue
      }
      applicablePoints += 1
      const group = emptyGroup()
      const jobs = Array.from({ length: runs }, (_, index) => ({ effect, breakpoint, index }))
      const results = await runPool(jobs, concurrency, (job) =>
        runCase({ effect: job.effect, breakpoint: job.breakpoint, fault: options.fault ?? 'none' }),
      )
      for (const result of results) recordRun(group, result)
      totalRuns += group.runs
      totalFailedRuns += group.failed
      for (const [kind, count] of Object.entries(group.failures)) {
        allFailureKinds[kind] = (allFailureKinds[kind] ?? 0) + count
      }
      entry.effects[effect] = { applicable: true, ...group }
    }
    breakpointGroups.push(entry)
  }

  const conclusion = totalFailedRuns === 0 && totalRuns > 0 ? 'pass' : 'fail'
  return {
    schema: 1,
    task: 'T03.7',
    generatedAt: startedAt,
    environment: {
      host: process.env.AURORA_MATRIX_ELECTRON === '1' ? 'electron' : 'node',
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      fixture: 'scripts/upgrade-crash-fixture.mjs',
      supervisor: 'scripts/upgrade-crash-matrix.mjs',
    },
    thresholds: {
      runsPerPoint: runs,
      restartsPerRun: 2,
      duplicateSideEffects: 0,
      silentLostPending: 0,
      messagePairingErrors: 0,
    },
    conclusion,
    summary: {
      effects: effects.length,
      breakpoints: breakpoints.length,
      applicablePoints,
      inapplicablePoints,
      totalRuns,
      failedRuns: totalFailedRuns,
      failuresByKind: allFailureKinds,
    },
    breakpoints: breakpointGroups,
  }
}

/** 自检：故意让夹具重复写 / 漏写 / 丢失未决 / 配对丢失，矩阵必须判失败；对照组必须通过。 */
export async function selfTest() {
  const scenarios = [
    {
      name: 'control-ok',
      effect: 'file',
      breakpoint: 'after-result',
      fault: 'none',
      expectOk: true,
    },
    {
      name: 'duplicate-write',
      effect: 'file',
      breakpoint: 'after-effect',
      fault: 'duplicate',
      expectOk: false,
      expectKinds: ['duplicate-side-effect'],
    },
    {
      name: 'drop-file-effect',
      effect: 'file',
      breakpoint: 'after-result',
      fault: 'drop-effect',
      expectOk: false,
      expectKinds: ['external-count-mismatch'],
    },
    {
      name: 'drop-command-effect',
      effect: 'command',
      breakpoint: 'after-result',
      fault: 'drop-effect',
      expectOk: false,
      expectKinds: ['external-count-mismatch'],
    },
    {
      name: 'drop-notify-effect',
      effect: 'notify',
      breakpoint: 'after-result',
      fault: 'drop-effect',
      expectOk: false,
      expectKinds: ['external-count-mismatch'],
    },
    {
      name: 'drop-pending',
      effect: 'notify',
      breakpoint: 'after-result',
      fault: 'drop-pending',
      expectOk: false,
      expectKinds: ['silent-lost-pending'],
    },
    {
      name: 'drop-projection',
      effect: 'file',
      breakpoint: 'after-message',
      fault: 'drop-projection',
      expectOk: false,
      expectKinds: ['missing-projected-tool-result'],
    },
  ]
  const results = []
  for (const scenario of scenarios) {
    const run = await runCase({
      effect: scenario.effect,
      breakpoint: scenario.breakpoint,
      fault: scenario.fault,
    })
    const detected = scenario.expectOk
      ? run.ok
      : !run.ok && (scenario.expectKinds ?? []).every((kind) => run.failures.includes(kind))
    results.push({
      name: scenario.name,
      effect: scenario.effect,
      breakpoint: scenario.breakpoint,
      fault: scenario.fault,
      expectedOk: scenario.expectOk,
      actualOk: run.ok,
      failures: run.failures,
      detected,
    })
  }
  return {
    ok: results.every((item) => item.detected),
    results,
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args['self-test'] === 'true') {
    const report = await selfTest()
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    process.exit(report.ok ? 0 : 1)
  }
  const runs = args.runs === undefined ? 10 : Number(args.runs)
  const concurrency = args.concurrency === undefined ? 4 : Number(args.concurrency)
  const out = args.out === undefined ? DEFAULT_OUT : resolve(args.out)
  const report = await runMatrix({ runs, concurrency })
  await fsp.mkdir(dirname(out), { recursive: true })
  await fsp.writeFile(out, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  process.stdout.write(
    `T03.7 matrix conclusion=${report.conclusion} totalRuns=${report.summary.totalRuns} failedRuns=${report.summary.failedRuns} applicablePoints=${report.summary.applicablePoints} inapplicablePoints=${report.summary.inapplicablePoints}\n`,
  )
  process.stdout.write(`wrote ${out}\n`)
  process.exit(report.conclusion === 'pass' ? 0 : 1)
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  await main()
}
