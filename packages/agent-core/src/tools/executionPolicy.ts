import type { PermissionMode } from '@aurora/shared'

export type CommandPolicyDecision =
  | 'allow'
  | 'disabled'
  | 'readonly'
  | 'revoked'
  | 'session-required'
  | 'origin-denied'
  | 'project-required'
  | 'isolation-unavailable'
  | 'endpoint-unavailable'
  | 'handle-invalid'
  | 'policy-changed'
  | 'confirmation-required'
  /** 仅注册阶段（`{ enabled, mode }`）返回值：非只读档允许提供命令入口。 */
  | 'confirm'

export interface CommandAccess {
  enabled: boolean
  mode: PermissionMode
}

export interface CommandRequestPolicy extends CommandAccess {
  sessionId: string
  origin: string | undefined
  revoked: boolean
  confirmation: 'machine' | 'user' | undefined
  environment: 'trusted' | 'restricted'
  projectRoot?: string
  /** 当前策略代次；批准时的代次在 `approvedGeneration`，两者不同即旧批准失效。 */
  generation?: number
  approvedGeneration?: number
  /** 实际执行端是否可用；缺省视为可用，由主进程装配层显式注入。 */
  endpointAvailable?: boolean
  /** 当前执行句柄；与批准时句柄不同即旧批准失效。 */
  executionHandle?: string
  /** 批准时的执行句柄。 */
  approvedExecutionHandle?: string
}

const commandOrigins = new Set(['chat', 'edge-bar', 'resume', 'center', 'automation', 'subagent'])

/**
 * 命令执行策略的唯一纯判定（注册与执行共享）。
 *
 * - 只传 `{ enabled, mode }` 时是注册前判定：只决定是否向当前档位提供命令入口；
 * - 传完整请求时是执行前判定：再核对来源、会话、撤销、项目根、策略代次与确认结果；
 * - `restricted` 执行环境只有在 `endpointAvailable === true`（实时探针通过）且提供项目根时
 *   才允许走隔离执行端（私有工作副本）；执行端不可用一律拒绝，绝不自动回落主机。
 */
export function commandPolicy(input: CommandAccess | CommandRequestPolicy): CommandPolicyDecision {
  if (!input.enabled) return 'disabled'
  if (input.mode === 'readonly') return 'readonly'
  if (!('sessionId' in input)) return 'confirm'
  if (input.revoked) return 'revoked'
  if (!input.sessionId.trim()) return 'session-required'
  if (!input.origin || !commandOrigins.has(input.origin)) return 'origin-denied'
  if (
    input.generation !== undefined &&
    input.approvedGeneration !== undefined &&
    input.generation !== input.approvedGeneration
  )
    return 'policy-changed'
  if (input.environment === 'trusted' && input.endpointAvailable === false)
    return 'endpoint-unavailable'
  if (
    input.executionHandle !== undefined &&
    input.approvedExecutionHandle !== undefined &&
    input.executionHandle !== input.approvedExecutionHandle
  )
    return 'handle-invalid'
  if (input.environment !== 'trusted') {
    if (!input.projectRoot?.trim()) return 'project-required'
    if (input.endpointAvailable !== true) return 'isolation-unavailable'
  }
  if (input.confirmation !== 'user' && input.confirmation !== 'machine')
    return 'confirmation-required'
  return 'allow'
}
