/**
 * 命令执行策略的运行时适配（T01.3）。
 *
 * 纯判定在 `@aurora/agent-core` 的 `executionPolicy.ts`；本文件只负责把主进程的
 * live getter（设置 / 会话覆盖 / 项目根 / 受限开关）喂给它，并生成稳定的策略代次。
 * 代次包含设置、会话权限覆盖、会话绑定项目与受限开关：任一项变化，旧批准即失效。
 */
import {
  commandPolicy,
  parentSessionIdOf,
  type CommandPolicyDecision,
  type CommandRequestPolicy,
} from '@aurora/agent-core'
import {
  resolvePermissionMode,
  type Logger,
  type PermissionMode,
  type Settings,
} from '@aurora/shared'

export interface CommandPolicyRequest {
  sessionId?: string
  origin?: string
  confirmation?: 'machine' | 'user'
  signal?: AbortSignal
  policyGeneration?: number
  executionHandle?: string
}

export interface CommandPolicyRuntimeDeps {
  getSettings: () => Settings
  /** 会话级权限覆盖（子代理按父会话）；缺省跟随全局。 */
  sessionPermission?: (sessionId: string) => Promise<PermissionMode | undefined>
  /** 会话绑定项目 id（子代理按父会话）；用于策略代次。 */
  sessionProjectId?: (sessionId: string) => string | undefined
  /** 会话实际边界根（子代理按父会话）；用于策略代次与受限环境校验。 */
  sessionProjectRoot?: (sessionId: string) => string | undefined
  /** 是否处于受限执行环境（测试装配 / 内部开关）。 */
  restricted?: () => boolean
  /** 受限模式下隔离驱动是否可用（实时读取驱动探针状态）。 */
  endpointAvailable?: () => boolean
  logger?: Logger
  /** 执行端句柄；缺省每次构造一个进程内唯一值。 */
  executionHandle?: string
}

export interface CommandPolicyRuntime {
  evaluate(request: CommandPolicyRequest): Promise<CommandPolicyDecision>
  generation(sessionId?: string): Promise<number>
  handle(): string
  environment(): 'trusted' | 'restricted'
  endpointAvailable(): boolean
  bump(): void
}

export function createCommandPolicyRuntime(deps: CommandPolicyRuntimeDeps): CommandPolicyRuntime {
  let revision = 1
  const fingerprints = new Map<string, string>()
  let generationValue = revision
  const handle = deps.executionHandle ?? `command-execution-${Math.random().toString(36).slice(2)}`
  const restricted = (): boolean => deps.restricted?.() === true

  const generation = async (sessionId?: string): Promise<number> => {
    const settings = deps.getSettings()
    const globalMode = resolvePermissionMode(settings)
    const id = parentSessionIdOf(sessionId?.trim() ?? '')
    const override = id === '' ? undefined : await deps.sessionPermission?.(id)
    const projectId = id === '' ? undefined : deps.sessionProjectId?.(id)
    const projectRoot = id === '' ? undefined : deps.sessionProjectRoot?.(id)
    const fingerprint = JSON.stringify({
      revision,
      globalMode,
      permissionMode: settings.agent.permissionMode,
      confirmSensitiveTools: settings.advanced.confirmSensitiveTools,
      toolsEnabled: settings.agent.tools.enabled,
      terminalEnabled: settings.agent.tools.terminal.enabled,
      terminalShell: settings.agent.tools.terminal.shell,
      allowPatterns: settings.agent.tools.terminal.allowPatterns,
      override,
      projectId,
      projectRoot,
      restricted: restricted(),
      sandboxEndpoint: !restricted() || deps.endpointAvailable?.() === true,
    })
    // 单调递增且按会话隔离：只有该会话的策略指纹真的变化才推进，
    // 其它会话的读取 / 变化不会把本会话的批准误判成失效。
    const key = id
    if (fingerprints.get(key) !== fingerprint) {
      fingerprints.set(key, fingerprint)
      generationValue += 1
    }
    return generationValue
  }

  const evaluate = async (request: CommandPolicyRequest): Promise<CommandPolicyDecision> => {
    const settings = deps.getSettings()
    const globalMode = resolvePermissionMode(settings)
    const sessionId = parentSessionIdOf(request.sessionId?.trim() ?? '')
    const override = sessionId === '' ? undefined : await deps.sessionPermission?.(sessionId)
    const mode = globalMode === 'readonly' ? globalMode : (override ?? globalMode)
    const environment = restricted() ? 'restricted' : 'trusted'
    const projectRoot = sessionId === '' ? undefined : deps.sessionProjectRoot?.(sessionId)
    const input: CommandRequestPolicy = {
      enabled: settings.agent.tools.enabled && settings.agent.tools.terminal.enabled,
      mode,
      sessionId,
      origin: request.origin,
      confirmation: request.confirmation,
      revoked: request.signal?.aborted === true,
      environment,
      ...(projectRoot === undefined ? {} : { projectRoot }),
      generation: await generation(sessionId),
      ...(request.policyGeneration === undefined
        ? {}
        : { approvedGeneration: request.policyGeneration }),
      endpointAvailable: !restricted() || deps.endpointAvailable?.() === true,
      executionHandle: handle,
      ...(request.executionHandle === undefined
        ? {}
        : { approvedExecutionHandle: request.executionHandle }),
    }
    return commandPolicy(input)
  }

  return {
    evaluate,
    generation,
    handle: () => handle,
    environment: () => (restricted() ? 'restricted' : 'trusted'),
    endpointAvailable: () => !restricted() || deps.endpointAvailable?.() === true,
    bump: () => {
      revision += 1
    },
  }
}
