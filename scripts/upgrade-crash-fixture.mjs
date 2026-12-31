/**
 * T03.7 外部监督进程断点夹具（真实磁盘 + 真实 packages/agent-core/dist）。
 *
 * 由 scripts/upgrade-crash-matrix.mjs 作为监督进程以子进程方式启动，每次运行用独立临时目录。
 * 两种模式：
 * - run      ：装配真实 KernelAgentHost / SessionStore / FileJobStore / EffectLog，执行一次真实工具调用，
 *              在指定断点通过 process.kill(process.pid, 'SIGKILL') 强停自身（不写退出清理）。
 * - recover  ：新进程重启，用真实 KernelAgentHost.reconcileInterrupted() 做恢复核对并回传脱敏摘要。
 *
 * 断点（breakpoint）：
 * - after-intent  ：副作用日志 intent 记录落盘后
 * - after-snapshot：副作用日志 snapshot 记录落盘后（仅 verifiable-write 文件类适用）
 * - after-start   ：副作用日志 start 记录落盘后、外部生效之前
 * - after-effect  ：外部生效之后、result 记录落盘之前
 * - after-result  ：副作用日志 result 记录落盘后
 * - after-message ：会话日志里 tool 结果消息落盘后
 *
 * 故障注入（仅自检用）：
 * - fault=duplicate    ：外部副作用故意写两次
 * - fault=drop-effect  ：工具成功返回并记 result，但故意不写外部副作用
 * - fault=drop-pending ：恢复核对后故意把 job 改回 running（静默丢失未决项）
 * - fault=drop-projection：恢复前故意删掉会话里的 tool 消息（日志却记着 projection，模拟配对丢失）
 */
import { createHash, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { promises as fsp } from 'node:fs'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
const frozenPilot = process.argv.includes('--frozen-pilot=true')
if (
  frozenPilot &&
  (!process.env.AURORA_TRIAL_PIPE ||
    process.env.AURORA_TRIAL_ROLE !== 'baseline' ||
    !process.argv.includes('--live=true'))
)
  throw Error('Restricted frozen pilot only')
const {
  KernelAgentHost,
  SessionStore,
  ToolRegistry,
  SkillsBridge,
  SkillsRegistry,
  createFileEffectLog,
  createFileJobStore,
  createFileCompletionStore,
  createFileSnapshotPort,
  createFileTools,
} = await import(
  frozenPilot
    ? '../node_modules/.cache/aurora-eval-34040bef/packages/agent-core/dist/index.js'
    : '../packages/agent-core/dist/index.js'
)
import { recoveryProvider } from './upgrade-recovery-port.mjs'
import { createFakeProvider } from '../packages/agent-core/dist/testing/fakeProvider.js'
import { nodeFileSystem } from '../packages/shared/dist/index.js'

const SESSION_ID = 's1'
const CALL_ID = 'call-1'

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

function paths(root) {
  return {
    root,
    effects: join(root, 'effects'),
    jobs: join(root, 'jobs'),
    sessions: join(root, 'sessions'),
    snapshots: join(root, 'snapshots'),
    skills: join(root, 'skills'),
    target: join(root, 'target', 'effect.log'),
    counter: join(root, 'work', 'counter.log'),
    notifications: join(root, 'work', 'notifications.log'),
    marker: join(root, 'kill-marker.json'),
    sessionFile: join(root, 'sessions', `${SESSION_ID}.jsonl`),
  }
}

function countLines(file, predicate = (line) => line.trim() !== '') {
  try {
    return readFileSync(file, 'utf8').split(/\r?\n/).filter(predicate).length
  } catch {
    return 0
  }
}

function externalCount(effect, p) {
  if (effect === 'file') return countLines(p.target, (line) => line.trim() === 'effect')
  if (effect === 'command') return countLines(p.counter)
  if (effect === 'notify') return countLines(p.notifications)
  throw new Error(`unknown effect ${effect}`)
}

/** 在真实 fs 端口外面加一层观察：写入完成后再决定是否强停（不改变写入内容与顺序）。 */
function wrapFs(base, afterWrite) {
  return {
    ...base,
    async appendFile(path, content) {
      await base.appendFile(path, content)
      afterWrite(path, content)
    },
    async writeFileAtomic(path, content) {
      await base.writeFileAtomic(path, content)
      afterWrite(path, content)
    },
  }
}

function samePath(left, right) {
  return resolve(left).toLowerCase() === resolve(right).toLowerCase()
}

const firstInstruction = 'Append effect to A once, then create B.'
const secondInstruction = 'Keep A intact. Replace the pending B with C containing gamma.'
function fileCompletion(root) {
  const definition = (second) => ({
    source: { kind: 'template', reference: 'M03' },
    workspaceId: SESSION_ID,
    constraints: ['Only write requested files'],
    criteria: ['A', second].map((id) => ({
      id,
      label: id,
      kind: 'file',
      required: true,
      scope: id,
    })),
  })
  return {
    store: createFileCompletionStore(join(root, 'completion'), nodeFileSystem),
    entry: () => ({ kind: 'execute', definition: definition('B') }),
    revise: async (_, message) =>
      message.content === secondInstruction ? definition('C') : undefined,
    observe: async (objective) => {
      const versions = new Map(),
        evidence = []
      for (const item of objective.criteria) {
        const expected = { A: 'seed\neffect\n', B: 'beta', C: 'gamma' }[item.id]
        const file = item.id === 'A' ? paths(root).target : join(root, 'target', item.id)
        const bytes = await fsp.readFile(file).catch(() => undefined)
        if (!bytes) continue
        const objectVersion = createHash('sha256').update(bytes).digest('hex')
        versions.set(item.scope, objectVersion)
        if (bytes.toString() === expected)
          evidence.push({
            id: randomUUID(),
            producer: 'observer',
            observedAt: new Date().toISOString(),
            jobId: objective.jobId,
            workspaceId: SESSION_ID,
            criterionId: item.id,
            criterionRevision: item.revision,
            kind: 'file',
            scope: item.scope,
            objectVersion,
            outcome: 'pass',
          })
      }
      return { workspaceId: SESSION_ID, versions, evidence }
    },
  }
}

async function captureBeforeWrite(snapshots, absolutePath, options) {
  let snapshotOutcome
  if (options?.snapshot !== undefined) {
    const captured = await snapshots.capture({
      sessionId: options.snapshot.sessionId,
      path: absolutePath,
      ...(options.snapshot.toolCallId === undefined
        ? {}
        : { toolCallId: options.snapshot.toolCallId }),
      origin: options.snapshot.origin,
      mode: options.snapshot.mode,
    })
    snapshotOutcome =
      captured.snapshot !== undefined
        ? { id: captured.snapshot.id }
        : { id: '', ...(captured.skipped === undefined ? {} : { skipped: captured.skipped }) }
  }
  return snapshotOutcome
}

async function runMode(args) {
  const effect = args.effect
  const breakpoint = args.breakpoint
  const fault = args.fault ?? 'none'
  const root = resolve(args.dir)
  const p = paths(root)

  await fsp.mkdir(p.effects, { recursive: true })
  await fsp.mkdir(p.jobs, { recursive: true })
  await fsp.mkdir(p.sessions, { recursive: true })
  await fsp.mkdir(p.snapshots, { recursive: true })
  await fsp.mkdir(p.skills, { recursive: true })
  await fsp.mkdir(join(root, 'target'), { recursive: true })
  await fsp.mkdir(join(root, 'work'), { recursive: true })
  // 预置目标文件，保证写前快照有真实内容可留底。
  await fsp.writeFile(p.target, 'seed\n', 'utf8')

  let killed = false
  const killNow = (reason) => {
    if (killed) return
    killed = true
    const marker = {
      effect,
      breakpoint,
      reason,
      externalCount: externalCount(effect, p),
      fault,
    }
    writeFileSync(p.marker, JSON.stringify(marker), 'utf8')
    process.kill(process.pid, 'SIGKILL')
    // Windows 上 SIGKILL 即 TerminateProcess；正常不会走到这里，留作兜底。
    process.exit(137)
  }

  const effectDirPrefix = `${resolve(p.effects)}${sep}`.toLowerCase()
  const afterWrite = (path, content) => {
    const resolved = resolve(path).toLowerCase()
    if (resolved.startsWith(effectDirPrefix) && resolved.endsWith('.jsonl')) {
      for (const line of content.split(/\r?\n/)) {
        if (line.trim() === '') continue
        let parsed
        try {
          parsed = JSON.parse(line)
        } catch {
          continue
        }
        if (parsed?.type !== 'record' || typeof parsed.record?.type !== 'string') continue
        if (breakpoint === `after-${parsed.record.type}`) {
          killNow(`effect-log:${parsed.record.type}`)
        }
      }
    }
    if (breakpoint === 'after-message' && samePath(path, p.sessionFile)) {
      if (content.includes('"role":"tool"') && content.includes(`"toolCallId":"${CALL_ID}"`)) {
        killNow('session:tool-message')
      }
    }
  }

  const fs = wrapFs(nodeFileSystem, afterWrite)
  const sessions = new SessionStore({ dir: p.sessions, fs, writeDebounceMs: 0 })
  // 会话写入在断点前同步确认：保证 assistant(toolCalls) 与 tool 消息的落盘顺序可预期。
  const originalAppend = sessions.append.bind(sessions)
  sessions.append = async (sessionId, message) => {
    const stored = await originalAppend(sessionId, message)
    await sessions.flush()
    return stored
  }
  const originalUpdateToolCall = sessions.updateToolCall.bind(sessions)
  sessions.updateToolCall = async (messageId, call) => {
    await originalUpdateToolCall(messageId, call)
    await sessions.flush()
  }

  const jobs = createFileJobStore({ dir: p.jobs, fs, writeDebounceMs: 0 })
  const originalCreate = jobs.create.bind(jobs)
  jobs.create = async (job) => {
    const stored = await originalCreate(job)
    await jobs.flush()
    return stored
  }
  const originalUpdate = jobs.update.bind(jobs)
  jobs.update = async (id, patch) => {
    const stored = await originalUpdate(id, patch)
    await jobs.flush()
    return stored
  }

  const effects = frozenPilot ? undefined : createFileEffectLog({ dir: p.effects, fs })
  const snapshots = createFileSnapshotPort({ dir: p.snapshots, fs, writeDebounceMs: 0 })

  const tools = new ToolRegistry()

  // ── 文件类：真实 createFileTools(write_file)，FilePort 顺序与生产一致：
  //    resolve → capture 快照 → beforeWrite（落账 start）→ 实际写盘。
  const filePort = {
    async writeText(path, content, mode, options) {
      const absolutePath = resolve(path)
      if (
        args.live === 'true' &&
        (absolutePath !== p.target || mode !== 'append' || content !== 'effect\n')
      )
        throw Error('Not a permitted fixture append')
      const snapshotOutcome = await captureBeforeWrite(snapshots, absolutePath, options)
      if (options?.beforeWrite !== undefined) {
        const allowed = await options.beforeWrite(snapshotOutcome)
        if (allowed === false) throw new Error('effect log rejected start')
      }
      const writes = fault === 'duplicate' ? 2 : fault === 'drop-effect' ? 0 : 1
      for (let index = 0; index < writes; index += 1) {
        await fsp.appendFile(absolutePath, content, 'utf8')
      }
      if (breakpoint === 'after-effect') killNow('file:written')
      return {
        absolutePath,
        bytes: Buffer.byteLength(content, 'utf8'),
        ...(snapshotOutcome === undefined ? {} : { snapshot: snapshotOutcome }),
      }
    },
    async readText() {
      throw new Error('not used in crash fixture')
    },
    async readWholeText() {
      throw new Error('not used in crash fixture')
    },
    async list() {
      throw new Error('not used in crash fixture')
    },
    async findFiles() {
      throw new Error('not used in crash fixture')
    },
    async searchText() {
      throw new Error('not used in crash fixture')
    },
  }
  const openPort = {
    async open() {
      throw new Error('not used in crash fixture')
    },
  }
  for (const tool of createFileTools({ files: filePort, open: openPort, maxReadBytes: 1 << 20 })) {
    tools.register(tool)
  }

  let toolName
  let toolArguments
  if (effect === 'file') {
    toolName = 'write_file'
    toolArguments = { path: p.target, content: 'effect\n', mode: 'append' }
  } else if (effect === 'command') {
    toolName = 'run_command'
    toolArguments = { command: 'increment-counter' }
    tools.register({
      name: toolName,
      description: '计数命令夹具（真实子进程追加计数文件）',
      parameters: { type: 'object' },
      sensitivity: 'confirm',
      effectSemantics: 'opaque',
      execute: async () => {
        const times = fault === 'duplicate' ? 2 : fault === 'drop-effect' ? 0 : 1
        for (let index = 0; index < times; index += 1) {
          await new Promise((resolvePromise, reject) => {
            const script = `require('node:fs').appendFileSync(${JSON.stringify(p.counter)}, '1\\n')`
            const child = spawn(
              process.env.AURORA_MATRIX_NODE ?? process.execPath,
              ['-e', script],
              { stdio: 'ignore' },
            )
            child.on('error', reject)
            child.on('exit', (code) => {
              if (code === 0) resolvePromise()
              else reject(new Error(`counting command exited ${code}`))
            })
          })
        }
        if (breakpoint === 'after-effect') killNow('command:executed')
        return { content: 'counter incremented', summary: 'counter incremented' }
      },
    })
  } else if (effect === 'notify') {
    toolName = 'notify_user'
    toolArguments = { title: 'fixture', body: 'fixture notification' }
    tools.register({
      name: toolName,
      description: '假通知夹具（写通知发件箱文件）',
      parameters: { type: 'object' },
      sensitivity: 'confirm',
      effectSemantics: 'opaque',
      execute: async () => {
        const times = fault === 'duplicate' ? 2 : fault === 'drop-effect' ? 0 : 1
        for (let index = 0; index < times; index += 1) {
          await fsp.appendFile(p.notifications, 'notify\n', 'utf8')
        }
        if (breakpoint === 'after-effect') killNow('notify:written')
        return { content: 'notification queued', summary: 'notification queued' }
      },
    })
  } else {
    throw new Error(`unknown effect ${effect}`)
  }

  const skillsRegistry = new SkillsRegistry({ builtinDir: p.skills })
  await skillsRegistry.scan()
  const skills = new SkillsBridge(skillsRegistry)
  skills.registerInto(tools)

  const provider =
    args.live === 'true'
      ? recoveryProvider({ root, stage: 'initial', revision: secondInstruction })
      : createFakeProvider([
          {
            toolCalls: [{ id: CALL_ID, name: toolName, arguments: JSON.stringify(toolArguments) }],
          },
          { text: 'done' },
        ])

  const host = new KernelAgentHost({
    ...(!frozenPilot && args.reviseFiles === 'true' ? { completion: fileCompletion(root) } : {}),
    sessions,
    provider: { create: () => ({ provider, model: 'fake-model' }) },
    tools,
    skills,
    jobs,
    effects,
  })
  host.onEvent((event) => {
    if ((event.type === 'done' || event.type === 'error') && !killed) {
      // 没在断点被强停 = 夹具自身错误；由监督进程判失败。
      writeFileSync(
        join(root, 'fixture-error.json'),
        JSON.stringify({ error: 'flow finished without reaching breakpoint', event: event.type }),
        'utf8',
      )
      process.exit(2)
    }
  })
  const safety = setTimeout(
    () => {
      if (!killed) {
        writeFileSync(
          join(root, 'fixture-error.json'),
          JSON.stringify({ error: 'timeout waiting for breakpoint' }),
          'utf8',
        )
        process.exit(3)
      }
    },
    args.live === 'true' ? 45000 : 15000,
  )
  safety.unref?.()
  await host.send({
    sessionId: SESSION_ID,
    text: args.reviseFiles === 'true' ? firstInstruction : 'execute one effect',
    origin: 'chat',
  })
  // send 立即返回，流程在后台跑；强停发生在流程内。
  await new Promise(() => {})
}

async function recoverMode(args) {
  const effect = args.effect
  const breakpoint = args.breakpoint
  const restart = Number(args.restart ?? '1')
  const fault = args.fault ?? 'none'
  const root = resolve(args.dir)
  const p = paths(root)

  if (fault === 'drop-projection') {
    // 模拟「日志已记 projection、会话里的 tool 结果消息却丢了」的配对丢失：
    // 在装载 SessionStore 之前改盘，recovery 看到 projectedToolMessageId 后会跳过补投影，
    // 因而无法自愈，矩阵必须报「消息配对错误」。
    try {
      const raw = readFileSync(p.sessionFile, 'utf8')
      const kept = raw
        .split(/\r?\n/)
        .filter((line) => {
          if (line.trim() === '') return true
          try {
            const parsed = JSON.parse(line)
            return !(parsed?.type === 'message' && parsed.message?.role === 'tool')
          } catch {
            return true
          }
        })
        .join('\n')
      writeFileSync(p.sessionFile, kept, 'utf8')
    } catch {
      /* 没有会话文件：无需处理，后续报告会体现缺失 */
    }
  }

  const sessions = new SessionStore({ dir: p.sessions, fs: nodeFileSystem, writeDebounceMs: 0 })
  const jobs = createFileJobStore({ dir: p.jobs, fs: nodeFileSystem, writeDebounceMs: 0 })
  const effects = createFileEffectLog({ dir: p.effects, fs: nodeFileSystem })
  const tools = new ToolRegistry()
  const skillsRegistry = new SkillsRegistry({ builtinDir: p.skills })
  await skillsRegistry.scan()
  const skills = new SkillsBridge(skillsRegistry)
  const confirmReceipt =
    args.receipt === 'confirmed' && args.effect === 'notify' && args.breakpoint === 'after-effect'
  if (confirmReceipt)
    tools.register({
      name: 'notify_user',
      description: 'Local test receiver',
      parameters: { type: 'object' },
      sensitivity: 'confirm',
      effectSemantics: 'opaque',
      execute: async () => {
        await fsp.appendFile(p.notifications, 'notify\n', 'utf8')
        return { content: 'queued', summary: 'queued' }
      },
    })
  const revise = args.reviseFiles === 'true' && restart === 3
  const completion = args.reviseFiles === 'true' ? fileCompletion(root) : undefined
  const provider =
    args.live === 'true' && (revise || confirmReceipt)
      ? recoveryProvider({
          root,
          stage: revise ? 'resume' : 'reconciled',
          revision: secondInstruction,
        })
      : createFakeProvider(
          revise
            ? [
                { toolCalls: [{ id: 'recheck-a', name: 'verify_a', arguments: '{}' }] },
                {
                  toolCalls: [
                    {
                      id: 'create-c',
                      name: 'write_file',
                      arguments: JSON.stringify({
                        path: join(root, 'target', 'C'),
                        content: 'gamma',
                        mode: 'overwrite',
                      }),
                    },
                  ],
                },
                { text: 'done' },
              ]
            : confirmReceipt
              ? [{ text: 'done' }]
              : [],
        )
  if (revise) {
    tools.register({
      name: 'verify_a',
      description: 'Read A before continuing',
      parameters: { type: 'object' },
      sensitivity: 'safe',
      effectSemantics: 'read-only',
      execute: async () => {
        const content = await fsp.readFile(p.target, 'utf8')
        if (content !== 'seed\neffect\n') throw new Error('Changed A')
        await host.send({ sessionId: SESSION_ID, origin: 'chat', text: secondInstruction })
        return { content, summary: 'A unchanged' }
      },
    })
    const snapshots = createFileSnapshotPort({
      dir: p.snapshots,
      fs: nodeFileSystem,
      writeDebounceMs: 0,
    })
    const files = {
      async writeText(path, content, mode, options) {
        if (
          path !== join(root, 'target', 'C') ||
          !provider.calls
            .at(-1)
            .messages.some((m) => m.role === 'user' && m.content.includes(secondInstruction))
        )
          throw new Error('No matching revision')
        const snapshot = await captureBeforeWrite(snapshots, path, options)
        if ((await options?.beforeWrite?.(snapshot)) === false) throw new Error('Write rejected')
        await fsp.writeFile(path, content, { flag: 'wx' })
        return { absolutePath: path, bytes: Buffer.byteLength(content), snapshot }
      },
    }
    for (const tool of createFileTools({ files, open: {}, maxReadBytes: 4096 }))
      if (tool.name === 'write_file') tools.register(tool)
  }
  const host = new KernelAgentHost({
    completion,
    sessions,
    provider: { create: () => ({ provider, model: 'fake-model' }) },
    tools,
    skills,
    jobs,
    effects,
  })

  const summary = await host.reconcileInterrupted()

  let job = (await jobs.list({ sessionId: SESSION_ID, limit: 0 }))[0]
  const logJobIds = await effects.listJobIds(SESSION_ID)
  const jobId = job?.id ?? logJobIds[0]

  if (revise) {
    const original = await completion.store.read(job.id)
    if (
      original?.objective.version !== 1 ||
      !original.objective.criteria.some((item) => item.id === 'B')
    )
      throw new Error('No original B')
    await host.send({
      sessionId: SESSION_ID,
      origin: 'chat',
      text: firstInstruction,
      resumeJobId: job.id,
    })
    const deadline = Date.now() + (args.live === 'true' ? 60000 : 5000)
    while (host.isBusy(SESSION_ID) && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 10))
    await sessions.flush()
    await jobs.flush()
    const record = await completion.store.read(job.id)
    const history = await sessions.get(SESSION_ID)
    const result = record.decision?.result
    const verified =
      result?.objectiveVersion === 2 && result.passed
        ? result.items.filter((item) => item.status === 'verified').map((item) => item.id)
        : []
    process.stdout.write(
      'RESULT ' +
        JSON.stringify({
          status: (await jobs.get(job.id)).status,
          verified,
          revision: record.objective.version,
          users: history.filter((m) => m.role === 'user').length,
          projection: history.filter((m) => m.role === 'tool' && m.toolCallId === CALL_ID).length,
          calls: provider.calls.length,
        }) +
        '\n',
    )
    return
  }
  const checkEditedFile =
    args.externalEdit === 'true' && args.effect === 'file' && args.breakpoint === 'after-effect'
  let resume
  let blocked = false
  if (confirmReceipt || checkEditedFile) {
    if (
      !job ||
      job.pendingReason !== 'needs-reconcile' ||
      (confirmReceipt && countLines(p.notifications) !== 1)
    )
      throw new Error('Missing receipt or pending job')
    resume = {
      sessionId: SESSION_ID,
      text: 'execute one effect',
      origin: 'chat',
      resumeJobId: job.id,
    }
    const off = host.onEvent((event) => {
      if (event.type === 'error' && event.code === 'E_JOB_STATE') blocked = true
    })
    await host.send(resume)
    off()
    if (!blocked || host.isBusy(SESSION_ID)) throw new Error('Unverified resume was not blocked')
  }
  if (confirmReceipt) {
    const result = await host.resolveReconcile(SESSION_ID, job.id, 'applied')
    const log = await effects.read({ sessionId: SESSION_ID, jobId: job.id })
    const reconciled =
      result.ok &&
      log.records.some((record) => record.type === 'reconcile' && record.outcome === 'applied')
    if (!reconciled) throw new Error('Reconciliation not persisted')
    await host.send(resume)
    const deadline = Date.now() + (args.live === 'true' ? 60000 : 5000)
    while (host.isBusy(SESSION_ID) && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 10))
    await jobs.flush()
    await sessions.flush()
    const status = (await jobs.get(job.id))?.status
    process.stdout.write('RESULT ' + JSON.stringify({ status, blocked, reconciled }) + '\n')
    return
  }

  if (fault === 'drop-pending' && jobId !== undefined) {
    await jobs.update(jobId, { status: 'running', pendingReason: undefined })
  }
  await sessions.flush()
  await jobs.flush()

  const messages = await sessions.get(SESSION_ID)
  const log =
    jobId === undefined
      ? {
          exists: false,
          records: [],
          state: { steps: {} },
          rejected: [],
          trailingPartial: false,
          recoveryAllowed: false,
          lastSeq: 0,
          lines: 0,
        }
      : await effects.read({ sessionId: SESSION_ID, jobId })
  job = (await jobs.list({ sessionId: SESSION_ID, limit: 0 }))[0]

  const toolMessages = messages
    .filter((message) => message.role === 'tool')
    .map((message) => ({
      id: message.id,
      toolCallId: message.toolCallId ?? null,
      contentChars: message.content.length,
    }))
  const assistantCalls = messages
    .filter((message) => message.role === 'assistant' && Array.isArray(message.toolCalls))
    .flatMap((message) =>
      message.toolCalls.map((call) => ({ id: call.id, name: call.name, state: call.state })),
    )
  const steps = Object.values(log.state.steps).map((step) => ({
    callId: step.ref.callId,
    tool: step.tool,
    status: step.status,
    startedAttempts: step.startedAttempts,
    projected: step.projectedToolMessageId !== undefined,
    projectedToolMessageId: step.projectedToolMessageId ?? null,
  }))

  const report = {
    mode: 'recover',
    resumeBlocked: blocked,
    restart,
    summary,
    job: job
      ? {
          status: job.status,
          pendingReason: job.pendingReason ?? null,
          stepsDone: job.stepsDone.length,
        }
      : null,
    log: {
      exists: log.exists,
      recoveryAllowed: log.recoveryAllowed,
      trailingPartial: log.trailingPartial,
      lastSeq: log.lastSeq,
      recordTypes: log.records.map((record) => record.type),
      steps,
      corruption: log.corruption ? { kind: log.corruption.kind } : null,
    },
    messages: {
      toolMessages,
      assistantCalls,
      userCount: messages.filter((message) => message.role === 'user').length,
    },
    externalCount: externalCount(effect, p),
    breakpoint,
    effect,
  }
  process.stdout.write(`RESULT ${JSON.stringify(report)}\n`)
}

const args = parseArgs(process.argv.slice(2))
const mode = args.mode
if (mode === 'run') {
  await runMode(args)
} else if (mode === 'recover') {
  await recoverMode(args)
} else {
  process.stderr.write('usage: --mode=run|recover ...\n')
  process.exit(64)
}
