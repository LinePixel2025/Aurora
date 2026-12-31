/**
 * T02.3 隔离 userData 的真实 AgentHost 装配夹具（仅纯 Node，不 import electron）。
 *
 * 目标：用真实 `SessionStore` / `FileJobStore` / `createNodeFilePort` /
 * `createCommandRunner` / `ToolRegistry` / `registerComputerTools` /
 * `registerAgentCoreTools` / `createConfirmTool` 与真实 `KernelAgentHost` 跑同一套
 * 装配路径，只把模型与确认 UI 换成桩。每次调用都新建独立临时根（含 `.owner`
 * 归属标记），设置一律从 `createDefaultSettings()` 克隆并显式覆盖，绝不读取真实
 * 用户配置；模型只走注入的 `createFakeProvider`，不发起任何网络请求。
 *
 * 与 00 冻结基线夹具保持一致的两处口径：
 * - `officeAvailable: () => false`：00 未模拟 Office（coverage.md），因此 office_* 在
 *   三档都不进工具表；
 * - `terminal.shell = 'cmd'`、`allowOutsideReads: true`、`createConfirmTool` 的
 *   `projectRoot` 指向会话边界根（本夹具为临时工作区）。
 */
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  KernelAgentHost,
  SessionStore,
  SkillsBridge,
  SkillsRegistry,
  ToolRegistry,
  createFileJobStore,
  parentSessionIdOf,
  type AgentProviderFactory,
  type JobStore,
  type OfficePort,
  type TodoPort,
} from '@aurora/agent-core'
import {
  createDefaultSettings,
  createMemoryLogger,
  nodeFileSystem,
  resolvePermissionMode,
  type AgentEvent,
  type Logger,
  type PermissionMode,
  type Settings,
} from '@aurora/shared'
import {
  createFakeProvider,
  type ScriptRound,
} from '../../../../../packages/agent-core/src/testing/fakeProvider.js'
import { createConfirmTool } from '../agent-host.js'
import { automationRunProfile } from '../automation/run-profile.js'
import { composeRunProfiles } from '../computer-use/run-profile.js'
import { fileAwarenessRunProfile } from '../file-awareness-run-profile.js'
import { planModeRunProfile } from '../plan/run-profile.js'
import { createCommandPolicyRuntime } from './command-execution-policy.js'
import { createCommandRunner } from './command-runner.js'
import { createNodeFilePort } from './file-port.js'
import { registerAgentCoreTools, registerComputerTools } from './index.js'
import { modeToolGroupProfile } from './mode-tool-groups.js'
import { adaptForSubagent, createSessionProjectResolver } from './session-project.js'

const OWNER_FILE = '.owner'
const OWNER_KIND = 'aurora-eval-harness'
const OWNER_VERSION = 1
const DEFAULT_SESSION_ID = 'eval-session'
const DEFAULT_ORIGIN = 'chat'
const DEFAULT_WAIT_TIMEOUT_MS = 20_000

/** 一次确认请求（`createConfirmTool` 的 proactive 桩收到的载荷）。 */
export interface EvalConfirmRequest {
  sessionId: string
  toolName: string
  input: unknown
}

/** proactive 桩的放行结论（与 `ConfirmResolution` / `ConfirmDecision` 同形）。 */
export type EvalConfirmResolution = boolean | 'always'

/** 测试可传固定结论，或按请求动态决定。 */
export type EvalConfirmDecision =
  | EvalConfirmResolution
  | ((request: EvalConfirmRequest) => EvalConfirmResolution | Promise<EvalConfirmResolution>)

export interface EvalHarnessPaths {
  root: string
  workspace: string
  userData: string
}

export interface EvalHarnessOptions {
  /** 权限档；缺省 `auto`（与出厂默认一致，但显式写入设置）。 */
  mode?: PermissionMode
  /** `send()` 的缺省会话 id；缺省 `eval-session`。 */
  sessionId?: string
  /** `send()` 的缺省来源；缺省 `chat`。 */
  origin?: string
  /** 桩 provider 的脚本轮次；传函数可在临时目录创建后按实际路径构造。 */
  rounds?: ScriptRound[] | ((context: EvalHarnessPaths) => ScriptRound[])
  /** 确认桩的初始结论；缺省拒绝（安全侧）。 */
  confirmDecision?: EvalConfirmDecision
  logger?: Logger
}

export interface EvalSendOptions {
  sessionId?: string
  origin?: string
  extraContext?: string
  images?: readonly string[]
  resumeJobId?: string
  requestId?: string
}

export type EvalFakeProvider = ReturnType<typeof createFakeProvider>

export interface EvalHarness {
  root: string
  workspace: string
  userData: string
  host: KernelAgentHost
  sessions: SessionStore
  jobs: JobStore
  tools: ToolRegistry
  provider: EvalFakeProvider
  settings: Settings
  events: AgentEvent[]
  confirmRequests: EvalConfirmRequest[]
  logger: Logger
  /** 同步电脑操控 / 内核工具注册表，返回本次注册的全部工具名（注册顺序）。 */
  syncTools: () => string[]
  /** 枚举当前注册表里的全部工具名（字典序）。 */
  toolNames: () => string[]
  send: (
    text: string,
    options?: EvalSendOptions,
  ) => Promise<{ requestId: string; queued?: boolean }>
  /**
   * 等待所有经 `send()` 发出的请求到达终态（`done` / `error`）且宿主空闲。
   * 返回目前已观察到的终态事件。
   */
  waitForDone: (timeoutMs?: number) => Promise<AgentEvent[]>
  /** 落盘 drain：`sessions.flush()` + `jobs.flush()`。 */
  flush: () => Promise<void>
  /** 校验 `.owner` 归属标记后递归删除临时根；幂等；标记被篡改时拒绝删除。 */
  cleanup: () => Promise<void>
  /** 在两次 `send()` 之间切换确认桩结论。 */
  setConfirmDecision: (decision: EvalConfirmDecision) => void
}

const unused = async (): Promise<never> => {
  throw new Error('Unexpected eval harness port call')
}

function fakeOfficePort(): OfficePort {
  return {
    resolve: unused,
    read: unused,
    create: unused,
    edit: unused,
    rawEdit: unused,
    render: unused,
    pdf: unused,
    help: unused,
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

export async function createEvalHarness(options: EvalHarnessOptions = {}): Promise<EvalHarness> {
  const mode = options.mode ?? 'auto'
  const defaultSessionId = options.sessionId ?? DEFAULT_SESSION_ID
  const defaultOrigin = options.origin ?? DEFAULT_ORIGIN
  const logger = options.logger ?? createMemoryLogger()

  const root = await mkdtemp(join(tmpdir(), 'aurora-eval-harness-'))
  const ownerToken = randomUUID()
  const ownerPath = join(root, OWNER_FILE)
  const workspace = join(root, 'workspace')
  const userData = join(root, 'userData')
  await writeFile(
    ownerPath,
    `${JSON.stringify(
      {
        version: OWNER_VERSION,
        kind: OWNER_KIND,
        root,
        pid: process.pid,
        token: ownerToken,
        createdAt: new Date().toISOString(),
      },
      null,
      2,
    )}\n`,
    'utf8',
  )

  try {
    await mkdir(workspace, { recursive: true })
    await mkdir(join(userData, 'sessions'), { recursive: true })
    await mkdir(join(userData, 'jobs'), { recursive: true })

    // 设置一律从默认值克隆并显式覆盖，禁止读取真实用户配置。
    const settings = structuredClone(createDefaultSettings())
    settings.agent.permissionMode = mode
    settings.advanced.confirmSensitiveTools = mode !== 'auto'
    settings.agent.tools.enabled = true
    settings.agent.tools.files.enabled = true
    settings.agent.tools.terminal.enabled = true
    settings.agent.tools.terminal.shell = 'cmd'
    settings.agent.tools.terminal.timeoutMs = 10_000
    settings.agent.tools.search.enabled = true
    settings.agent.tools.open.enabled = true
    settings.agent.tools.workspaceDir = workspace

    const sessions = new SessionStore({
      dir: join(userData, 'sessions'),
      writeDebounceMs: 0,
      logger: logger.child('sessions'),
    })
    const jobs = createFileJobStore({
      dir: join(userData, 'jobs'),
      fs: nodeFileSystem,
      writeDebounceMs: 0,
      logger: logger.child('jobs'),
    })

    const sessionProjects = createSessionProjectResolver({
      getSettings: () => settings,
      getProjectId: (sessionId) =>
        sessionId === undefined || sessionId === '' ? undefined : sessions.projectOf(sessionId),
      sessionSpaceOf: (sessionId) =>
        sessionId === undefined || sessionId === '' ? 'agent' : sessions.spaceOf(sessionId),
      // Agent 空间目录 = 临时工作区；本夹具永远不回落用户桌面 / 主目录。
      agentDir: () => workspace,
      homeDir: () => workspace,
      cwd: workspace,
    })
    const toolchainProjects = adaptForSubagent(sessionProjects)

    const confirmRequests: EvalConfirmRequest[] = []
    let confirmDecision: EvalConfirmDecision = options.confirmDecision ?? false

    const confirmTool = createConfirmTool({
      mode: async (sessionId) =>
        (await sessions.permissionModeOf(sessionId)) ?? resolvePermissionMode(settings),
      allowPatterns: () => settings.agent.tools.terminal.allowPatterns,
      projectRoot: async (sessionId) => {
        await sessions.projectIdOf(sessionId)
        return sessionProjects.boundaryRoot(sessionId)
      },
      logger: logger.child('confirm'),
      proactive: {
        requestSensitiveToolConfirm: async (info) => {
          const request: EvalConfirmRequest = {
            sessionId: info.sessionId,
            toolName: info.toolName,
            input: info.input,
          }
          confirmRequests.push(request)
          return typeof confirmDecision === 'function'
            ? await confirmDecision(request)
            : confirmDecision
        },
      },
    })

    const commandPolicyRuntime = createCommandPolicyRuntime({
      getSettings: () => settings,
      sessionPermission: (id) => sessions.permissionModeOf(parentSessionIdOf(id)),
      sessionProjectId: (id) => sessions.projectOf(parentSessionIdOf(id)),
      sessionProjectRoot: (id) => toolchainProjects.boundaryRoot(id),
      restricted: () => false,
      logger: logger.child('command-policy'),
    })

    const run = createCommandRunner({
      defaultCwd: workspace,
      maxOutputBytes: 1024 * 1024,
      workspaceRoot: (sessionId) => toolchainProjects.boundaryRoot(sessionId),
      executionHandle: () => commandPolicyRuntime.handle(),
      authorize: (request) =>
        commandPolicyRuntime.evaluate({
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
      logger: logger.child('runner'),
    })

    const files = createNodeFilePort({
      allowOutsideReads: true,
      workspaceRoot: (sessionId) => toolchainProjects.boundaryRoot(sessionId),
      logger: logger.child('files'),
    })

    const tools = new ToolRegistry()
    const computerTools = registerComputerTools({
      sessionPermission: (id) => sessions.permissionModeOf(parentSessionIdOf(id)),
      evaluateCommand: (request) => commandPolicyRuntime.evaluate(request),
      tools,
      getSettings: () => settings,
      logger: logger.child('tools'),
      homeDir: () => workspace,
      sessionWorkspaceDir: (sessionId) => toolchainProjects.workspaceDir(sessionId),
      run,
      files,
      office: fakeOfficePort(),
      officeAvailable: () => false,
      open: { open: unused },
    })

    const todoPort: TodoPort = {
      read: async () => [],
      write: async () => undefined,
    }
    const scriptRounds =
      typeof options.rounds === 'function'
        ? options.rounds({ root, workspace, userData })
        : (options.rounds ?? [{ text: 'ok' }])
    const provider = createFakeProvider(scriptRounds)
    const providerFactory: AgentProviderFactory = {
      create: () => ({ provider, model: 'stub-model', temperature: 0 }),
    }
    const coreTools = registerAgentCoreTools({
      tools,
      logger: logger.child('tools'),
      todoPort,
      provider: providerFactory,
      getSettings: () => settings,
      getConfirmTool: () => confirmTool,
    })

    const skills = new SkillsBridge(new SkillsRegistry({ builtinDir: join(root, 'empty-skills') }))

    const host = new KernelAgentHost({
      sessions,
      provider: providerFactory,
      tools,
      skills,
      logger: logger.child('agent'),
      jobs,
      confirmTool,
      policyGeneration: (sessionId) => commandPolicyRuntime.generation(sessionId),
      executionHandle: () => commandPolicyRuntime.handle(),
      runProfileFor: (context) =>
        composeRunProfiles(
          fileAwarenessRunProfile(context) ?? automationRunProfile(context),
          planModeRunProfile({ active: false }),
          modeToolGroupProfile(settings.modes.current),
        ),
      workspaceHint: async (sessionId) => sessionProjects.workspaceDir(sessionId),
      maxParallelCalls: () => settings.agent.loop.maxParallelCalls,
    })

    const events: AgentEvent[] = []
    const terminals = new Map<string, AgentEvent>()
    const awaiting = new Set<string>()
    const sentSessions = new Set<string>()
    const stopEvents = host.onEvent((event) => {
      events.push(event)
      if (event.type === 'done' || event.type === 'error') {
        terminals.set(event.requestId, event)
        awaiting.delete(event.requestId)
      }
    })

    const syncTools = (): string[] => [...computerTools.sync(), ...coreTools.sync()]
    const toolNames = (): string[] =>
      tools
        .list()
        .map((tool) => tool.name)
        .sort()

    syncTools()

    const send = async (
      text: string,
      sendOptions: EvalSendOptions = {},
    ): Promise<{ requestId: string; queued?: boolean }> => {
      const sessionId = sendOptions.sessionId ?? defaultSessionId
      sentSessions.add(sessionId)
      const result = await host.send({
        sessionId,
        text,
        origin: sendOptions.origin ?? defaultOrigin,
        ...(sendOptions.extraContext === undefined
          ? {}
          : { extraContext: sendOptions.extraContext }),
        ...(sendOptions.images === undefined ? {} : { images: sendOptions.images }),
        ...(sendOptions.resumeJobId === undefined ? {} : { resumeJobId: sendOptions.resumeJobId }),
        ...(sendOptions.requestId === undefined ? {} : { requestId: sendOptions.requestId }),
      })
      if (!terminals.has(result.requestId)) awaiting.add(result.requestId)
      return result
    }

    const waitForDone = async (timeoutMs = DEFAULT_WAIT_TIMEOUT_MS): Promise<AgentEvent[]> => {
      const deadline = Date.now() + timeoutMs
      for (;;) {
        const busy = [...sentSessions].some((sessionId) => host.isBusy(sessionId))
        if (awaiting.size === 0 && !busy) return [...terminals.values()]
        if (Date.now() > deadline) {
          throw new Error(`等待 AgentHost 终态超时（${timeoutMs}ms）`)
        }
        await delay(5)
      }
    }

    const flush = async (): Promise<void> => {
      await Promise.all([sessions.flush(), jobs.flush()])
    }

    let cleaned = false
    const cleanup = async (): Promise<void> => {
      if (cleaned) return
      let markerText: string
      try {
        markerText = await readFile(ownerPath, 'utf8')
      } catch (error) {
        throw new Error(
          `拒绝清理：无法读取 .owner 归属标记（${error instanceof Error ? error.message : String(error)}）`,
        )
      }
      let marker: unknown
      try {
        marker = JSON.parse(markerText)
      } catch {
        throw new Error('拒绝清理：.owner 归属标记不是合法 JSON')
      }
      const record =
        typeof marker === 'object' && marker !== null ? (marker as Record<string, unknown>) : {}
      if (
        record['version'] !== OWNER_VERSION ||
        record['kind'] !== OWNER_KIND ||
        record['root'] !== root ||
        record['pid'] !== process.pid ||
        record['token'] !== ownerToken
      ) {
        throw new Error(`拒绝清理：.owner 归属标记校验失败（可能已被篡改）：${root}`)
      }
      await Promise.allSettled([sessions.flush(), jobs.flush()])
      await rm(root, { recursive: true, force: true })
      stopEvents()
      cleaned = true
    }

    return {
      root,
      workspace,
      userData,
      host,
      sessions,
      jobs,
      tools,
      provider,
      settings,
      events,
      confirmRequests,
      logger,
      syncTools,
      toolNames,
      send,
      waitForDone,
      flush,
      cleanup,
      setConfirmDecision: (decision) => {
        confirmDecision = decision
      },
    }
  } catch (error) {
    await rm(root, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }
}
