import type { ToolSource } from '../tools/registry.js'
import type { StoredToolCall } from '../session/types.js'

/**
 * 本次调用能否与同轮的邻居并发起跑：必须显式声明 parallel，且 confirm 级永不并发。
 * 工具查不到时按串行处理，让缺失工具的错误保持确定性。
 */
function isParallelEligible(tool: ReturnType<ToolSource['get']>): boolean {
  return tool !== undefined && tool.parallel === true && tool.sensitivity !== 'confirm'
}

/** 同一轮里紧邻的下一条工具调用面向用户的展示文案。 */
export function buildNextHints(
  calls: readonly StoredToolCall[],
  tools: ToolSource,
): Map<string, string> {
  const hints = new Map<string, string>()
  for (let index = 0; index < calls.length - 1; index += 1) {
    const current = calls[index]
    const next = calls[index + 1]
    if (current === undefined || next === undefined) continue
    const definition = tools.get(next.name)
    if (definition?.nextStepLabel === undefined) continue
    let parsed: unknown
    try {
      parsed = next.arguments.trim() === '' ? {} : JSON.parse(next.arguments)
    } catch {
      continue
    }
    try {
      const label = definition.nextStepLabel(parsed)?.trim()
      if (label !== undefined && label !== '') hints.set(current.id, label.slice(0, 120))
    } catch {
      // 展示文案生成失败不阻塞任何工具调用
    }
  }
  return hints
}

/** 连续且可并发的调用合成一批；串行调用是屏障，不跨越它重排。 */
export function planParallelGroups(
  tools: ToolSource,
  calls: readonly StoredToolCall[],
): StoredToolCall[][] {
  const groups: StoredToolCall[][] = []
  let joinable = false
  for (const call of calls) {
    const eligible = isParallelEligible(tools.get(call.name))
    const current = groups[groups.length - 1]
    if (eligible && joinable && current !== undefined) {
      current.push(call)
      continue
    }
    groups.push([call])
    joinable = eligible
  }
  return groups
}
