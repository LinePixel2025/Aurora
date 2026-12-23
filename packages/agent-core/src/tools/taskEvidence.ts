import type {
  AgentToolCall,
  SubagentAccess,
  SubagentEvidence,
  SubagentKeyResult,
  SubagentStep,
  SubagentTranscriptMessage,
  SubagentTranscriptToolCall,
} from '@aurora/shared'
import type { ProviderModelTarget } from '../host/agentHost.js'
import type { StoredMessage } from '../session/types.js'

const MAX_STEP_ARGS_CHARS = 300
export const MAX_TRANSCRIPT_MESSAGES = 40
const MAX_TRANSCRIPT_TEXT_CHARS = 2_000
const MAX_TRANSCRIPT_TOOL_CHARS = 1_200
const MAX_TRANSCRIPT_ARGS_CHARS = 400
const MAX_EVIDENCE_FILES = 40
const MAX_EVIDENCE_KEY_RESULTS = 20
const MAX_EVIDENCE_FAILURES = 12
const MAX_EVIDENCE_ITEM_CHARS = 240
const MAX_EVIDENCE_PATH_CHARS = 300
const PATH_ARG_KEYS = [
  'path',
  'file_path',
  'filePath',
  'dir',
  'directory',
  'cwd',
  'target',
] as const
const ABSOLUTE_PATH_PATTERN = /^(?:[A-Za-z]:[\\/]|\\\\|\/)/

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

export function collectSubagentEvidence(
  messages: readonly StoredMessage[],
  state: { pending: boolean; firstError?: string },
): SubagentEvidence {
  const outputs = new Map<string, string>()
  for (const message of messages) {
    if (message.role === 'tool' && message.toolCallId !== undefined) {
      outputs.set(message.toolCallId, message.content)
    }
  }
  const touchedFiles: string[] = []
  const seenFiles = new Set<string>()
  const keyResults: SubagentKeyResult[] = []
  const failures: string[] = []
  for (const message of messages) {
    if (message.role !== 'assistant') continue
    for (const call of message.toolCalls ?? []) {
      try {
        const args: unknown = JSON.parse(call.arguments)
        if (typeof args === 'object' && args !== null && !Array.isArray(args)) {
          for (const key of PATH_ARG_KEYS) {
            const value = (args as Record<string, unknown>)[key]
            if (typeof value !== 'string' || !ABSOLUTE_PATH_PATTERN.test(value.trim())) continue
            const path = truncateReport(value.trim(), MAX_EVIDENCE_PATH_CHARS)
            if (seenFiles.has(path)) continue
            seenFiles.add(path)
            if (touchedFiles.length < MAX_EVIDENCE_FILES) touchedFiles.push(path)
          }
        }
      } catch {
        // 入参不是合法 JSON（例如失败于参数校验）时只跳过「触及文件」提取，不影响其它证据。
      }
      const output = outputs.get(call.id) ?? ''
      if (call.state === 'error') {
        if (failures.length < MAX_EVIDENCE_FAILURES) {
          const detail = oneLine(output !== '' ? output : (call.outputSummary ?? '执行失败'))
          failures.push(truncateReport(`${call.name}：${detail}`, MAX_EVIDENCE_ITEM_CHARS * 2))
        }
        continue
      }
      const resultText = oneLine(output !== '' ? output : (call.outputSummary ?? ''))
      if (resultText !== '' && keyResults.length < MAX_EVIDENCE_KEY_RESULTS) {
        keyResults.push({
          tool: call.name,
          summary: truncateReport(resultText, MAX_EVIDENCE_ITEM_CHARS),
        })
      }
    }
  }
  if (state.pending && failures.length < MAX_EVIDENCE_FAILURES) {
    failures.push('已达到子代理轮次上限，以上为部分结果')
  }
  if (state.firstError !== undefined && failures.length < MAX_EVIDENCE_FAILURES) {
    failures.push(`执行错误：${truncateReport(oneLine(state.firstError), MAX_EVIDENCE_ITEM_CHARS)}`)
  }
  return { touchedFiles, keyResults, failures: failures.slice(0, MAX_EVIDENCE_FAILURES) }
}

const EVIDENCE_ACCESS_LABELS: Record<SubagentAccess, string> = {
  read: '只读',
  write: '可写文件',
  execute: '可写文件并执行命令',
}

export function formatEvidenceSection(
  evidence: SubagentEvidence,
  access: SubagentAccess,
  model: ProviderModelTarget,
  maxChars: number,
): string {
  const lines: string[] = [
    '',
    '',
    '---',
    '### 子代理证据',
    `- 实际档位：${EVIDENCE_ACCESS_LABELS[access]}（${access}）；实际模型：${model.providerId} · ${model.model}`,
  ]
  if (evidence.touchedFiles.length > 0) {
    lines.push('- 触及文件：')
    for (const file of evidence.touchedFiles) lines.push(`  - ${file}`)
  }
  if (evidence.keyResults.length > 0) {
    lines.push('- 关键工具结果：')
    for (const item of evidence.keyResults) lines.push(`  - ${item.tool}：${item.summary}`)
  }
  if (evidence.failures.length > 0) {
    lines.push('- 失败 / 未完成：')
    for (const item of evidence.failures) lines.push(`  - ${item}`)
  }
  return truncateReport(lines.join('\n'), maxChars, '\n…（子代理证据过长，已截断）')
}

export function upsertToolStep(
  steps: SubagentStep[],
  call: AgentToolCall,
  fallbackId: string,
): void {
  const existing = steps.find((step) => step.kind === 'tool' && step.id === call.id)
  const args = compactArgs(call.input)
  const next: SubagentStep = {
    id: call.id === '' ? fallbackId : call.id,
    kind: 'tool',
    name: call.name,
    state: call.state,
    ...(call.outputSummary === undefined ? {} : { summary: call.outputSummary }),
    ...(args === undefined ? {} : { args }),
  }
  if (existing === undefined) {
    steps.push(next)
    return
  }
  Object.assign(existing, next)
}

function compactArgs(input: unknown, max = MAX_STEP_ARGS_CHARS): string | undefined {
  if (input === undefined) return undefined
  try {
    const text = typeof input === 'string' ? input : JSON.stringify(input)
    if (text === undefined) return undefined
    return truncateReport(text, max, '…')
  } catch {
    return undefined
  }
}

export function pruneSteps(steps: SubagentStep[], maxSteps: number): void {
  while (steps.length > maxSteps) steps.splice(1, 1)
}

export function truncateReport(text: string, max: number, suffix = '…（已截断）'): string {
  return text.length <= max ? text : `${text.slice(0, max)}${suffix}`
}

export function projectTranscript(messages: StoredMessage[]): {
  messages: SubagentTranscriptMessage[]
  truncated: boolean
} {
  const out: SubagentTranscriptMessage[] = []
  const calls = new Map<string, SubagentTranscriptToolCall>()
  for (const message of messages) {
    if (message.role === 'user') {
      out.push({
        id: message.id,
        role: 'user',
        text: truncateReport(message.content, MAX_TRANSCRIPT_TEXT_CHARS),
      })
      continue
    }
    if (message.role === 'assistant') {
      const toolCalls = (message.toolCalls ?? []).map((call) => {
        const args = compactArgs(call.arguments, MAX_TRANSCRIPT_ARGS_CHARS)
        const item: SubagentTranscriptToolCall = {
          id: call.id,
          name: call.name,
          state: call.state,
          ...(args === undefined ? {} : { args }),
          ...(call.outputSummary === undefined ? {} : { summary: call.outputSummary }),
        }
        calls.set(call.id, item)
        return item
      })
      out.push({
        id: message.id,
        role: 'assistant',
        ...(message.content === ''
          ? {}
          : { text: truncateReport(message.content, MAX_TRANSCRIPT_TEXT_CHARS) }),
        ...(toolCalls.length === 0 ? {} : { toolCalls }),
      })
      continue
    }
    const target = message.toolCallId === undefined ? undefined : calls.get(message.toolCallId)
    if (target !== undefined) {
      target.output = truncateReport(message.content, MAX_TRANSCRIPT_TOOL_CHARS)
    }
  }

  if (out.length <= MAX_TRANSCRIPT_MESSAGES) return { messages: out, truncated: false }
  const head = out.slice(0, 2)
  const tail = out.slice(out.length - (MAX_TRANSCRIPT_MESSAGES - 2))
  return { messages: [...head, ...tail], truncated: true }
}
