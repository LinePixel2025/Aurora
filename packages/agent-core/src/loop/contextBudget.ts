import type { ChatRequestMessage, LlmToolDefinition } from '../llm/types.js'
import { DEFAULT_MAX_CHARS } from '../session/history.js'
import {
  isWrappedToolResult,
  readWrappedToolResult,
  replaceWrappedToolResultData,
} from './toolResultIsolation.js'

/**
 * 预算口径只依赖这个纯函数端口。阶段 2 接入真实 tokenizer 后替换实现即可，
 * 上层不再各算一套。缺省的 1/3 系数刻意偏保守：它服务上下文安全，不用于计费。
 */
export type CountTokens = (text: string, model?: string) => number

export const CONTEXT_HISTORY_RATIO = 0.6
export const CONTEXT_OUTPUT_RATIO = 0.15
export const CONTEXT_MIN_HISTORY_TOKENS = 2_048
export const CONTEXT_MAX_HISTORY_TOKENS = 120_000
export const DEFAULT_OUTPUT_TOKENS = 8_192

export function conservativeTokenCount(text: string): number {
  if (text === '') return 0
  return Math.ceil(text.length / 3)
}

export interface ContextBudgetInput {
  contextWindow: number
  systemPrompt: string
  tools: readonly LlmToolDefinition[]
  maxOutputTokens?: number
  countTokens?: CountTokens
}

/**
 * `undefined` 表示模型窗口未知，调用方必须继续走 60k 字符的旧路径。
 * 已知窗口时，工具面与提示词按实际下发形状扣费，历史只占窗口的 60%。
 */
export function calculateHistoryTokenBudget(input: ContextBudgetInput): number | undefined {
  if (!Number.isFinite(input.contextWindow) || input.contextWindow <= 0) return undefined
  const count = input.countTokens ?? conservativeTokenCount
  const window = Math.floor(input.contextWindow)
  const systemTokens = count(input.systemPrompt)
  const toolTokens = count(JSON.stringify(input.tools))
  const configuredOutput = input.maxOutputTokens ?? 0
  const outputReserve =
    configuredOutput > 0
      ? configuredOutput
      : Math.min(DEFAULT_OUTPUT_TOKENS, Math.max(1, Math.ceil(window * CONTEXT_OUTPUT_RATIO)))
  const available =
    Math.floor(window * CONTEXT_HISTORY_RATIO) - systemTokens - toolTokens - outputReserve
  const upper = Math.min(
    CONTEXT_MAX_HISTORY_TOKENS,
    Math.max(1, Math.floor(window * CONTEXT_HISTORY_RATIO)),
  )
  return Math.max(1, Math.min(upper, Math.max(CONTEXT_MIN_HISTORY_TOKENS, available)))
}

/** 与请求体同形的消息重量：正文 + 工具参数；图片按固定块估算。 */
export function chatMessageTokens(
  message: ChatRequestMessage,
  countTokens: CountTokens = conservativeTokenCount,
): number {
  // 旧会话 / 流中断可能留下没有正文或工具参数半截的调用；预算只统计实际存在的内容，
  // 不能因为历史形状不完整而让新请求在到达 provider 之前崩掉。
  let tokens = countTokens(message.content ?? '')
  for (const call of message.toolCalls ?? []) tokens += countTokens(call.arguments ?? '')
  tokens += (message.images?.length ?? 0) * 800
  return tokens
}

export function chatMessagesTokens(
  messages: readonly ChatRequestMessage[],
  countTokens: CountTokens = conservativeTokenCount,
): number {
  let total = 0
  for (const message of messages) total += chatMessageTokens(message, countTokens)
  return total
}

export interface CompactChatContextOptions {
  /** 已知 token 预算；缺省表示窗口未知，沿用字符上限而不启用轮内裁剪。 */
  maxTokens?: number
  countTokens?: CountTokens
  /** 保留最近多少个已完成工具组。 */
  keepRecentGroups?: number
  /** 粘性触发或反应式恢复时为 true，不再检查 80% 阈值。 */
  force?: boolean
}

export interface CompactChatContextResult {
  messages: ChatRequestMessage[]
  compacted: boolean
  beforeTokens: number
  afterTokens: number
}

export const TOOL_RESULT_COMPACT_MARKER = '【Aurora 已裁剪工具结果】'
export const TOOL_ARGS_COMPACT_MARKER = '_aurora_truncated'

const TRIGGER_RATIO = 0.8
const TOOL_PREVIEW_CHARS = 200
const MAX_TOOL_ARGUMENT_CHARS = 4_000

function compactedToolResult(content: string): string {
  if (content.startsWith(TOOL_RESULT_COMPACT_MARKER)) return content
  if (isWrappedToolResult(content)) {
    const parsed = readWrappedToolResult(content)
    if (parsed !== undefined) {
      const replacement =
        `${TOOL_RESULT_COMPACT_MARKER} ${parsed.data.slice(0, TOOL_PREVIEW_CHARS)}\n` +
        '（已裁剪，原文见会话文件）'
      return replaceWrappedToolResultData(content, replacement)
    }
  }
  return `${TOOL_RESULT_COMPACT_MARKER} ${content.slice(0, TOOL_PREVIEW_CHARS)}\n（已裁剪，原文见会话文件）`
}

function compactedArguments(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      if (typeof parsed[TOOL_ARGS_COMPACT_MARKER] === 'string') return raw
    }
  } catch {
    // 半截调用也要换成合法 JSON，避免把旧的截断内容原样再发给严格网关。
  }
  return JSON.stringify({
    [TOOL_ARGS_COMPACT_MARKER]: true,
    preview: raw.slice(0, TOOL_PREVIEW_CHARS),
  })
}

/**
 * 只裁 `ChatRequestMessage[]` 的内容，不删消息、不移动 id，因此工具配对天然不变。
 * 最近若干工具调用组原样保留；更早组只压 tool 正文与超大 arguments。
 */
export function compactChatContext(
  messages: readonly ChatRequestMessage[],
  options: CompactChatContextOptions = {},
): CompactChatContextResult {
  const count = options.countTokens ?? conservativeTokenCount
  const historyMessages = messages.filter((message) => message.role !== 'system')
  const beforeTokens = chatMessagesTokens(historyMessages, count)
  const budget = options.maxTokens
  if (budget === undefined || budget <= 0) {
    return { messages: [...messages], compacted: false, beforeTokens, afterTokens: beforeTokens }
  }
  if (options.force !== true && beforeTokens <= Math.floor(budget * TRIGGER_RATIO)) {
    return { messages: [...messages], compacted: false, beforeTokens, afterTokens: beforeTokens }
  }

  const keepRecent = Math.max(0, Math.floor(options.keepRecentGroups ?? 3))
  const groups: number[] = []
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    if (message?.role === 'assistant' && (message.toolCalls?.length ?? 0) > 0) groups.push(index)
  }
  const retained = new Set(groups.slice(Math.max(0, groups.length - keepRecent)))
  const owner = new Map<number, number>()
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    if (message?.toolCallId === undefined) continue
    for (const groupIndex of groups) {
      if (groupIndex >= index) break
      const callIds = messages[groupIndex]?.toolCalls?.map((call) => call.id) ?? []
      if (callIds.includes(message.toolCallId)) owner.set(index, groupIndex)
    }
  }

  let compacted = false
  const out = messages.map((message, index) => {
    const groupIndex =
      message.role === 'assistant' && (message.toolCalls?.length ?? 0) > 0
        ? index
        : owner.get(index)
    if (groupIndex === undefined || retained.has(groupIndex)) return message
    let next = message
    if (message.role === 'tool') {
      const content = compactedToolResult(message.content)
      if (content !== message.content) {
        next = { ...message, content }
        compacted = true
      }
    }
    if (message.role === 'assistant' && (message.toolCalls?.length ?? 0) > 0) {
      const calls = message.toolCalls?.map((call) => {
        if (
          typeof call.arguments !== 'string' ||
          call.arguments.length <= MAX_TOOL_ARGUMENT_CHARS
        ) {
          return call
        }
        const argumentsText = compactedArguments(call.arguments)
        if (argumentsText !== call.arguments) compacted = true
        return { ...call, arguments: argumentsText }
      })
      if (calls !== undefined) next = { ...message, toolCalls: calls }
    }
    return next
  })
  const afterTokens = chatMessagesTokens(
    out.filter((message) => message.role !== 'system'),
    count,
  )
  return { messages: out, compacted, beforeTokens, afterTokens }
}

/** 低层响应里出现这些稳定措辞时，才把普通 400 改判成可恢复的上下文溢出。 */
export function looksLikeContextOverflow(message: string): boolean {
  return /context[_ -]?length[_ -]?exceeded|context length|maximum context|reduce the length|too many tokens/i.test(
    message,
  )
}

/** 旧字符预算的等价值，仅用于缺省未知窗口时保持请求体逐字兼容。 */
export const LEGACY_HISTORY_CHAR_BUDGET = DEFAULT_MAX_CHARS
