import { describe, expect, it } from 'vitest'
import type { ChatRequestMessage, LlmToolDefinition } from '../llm/types.js'
import {
  calculateHistoryTokenBudget,
  chatMessagesTokens,
  compactChatContext,
  fitTaskRequest,
  looksLikeContextOverflow,
  TOOL_ARGS_COMPACT_MARKER,
  TOOL_RESULT_COMPACT_MARKER,
} from './contextBudget.js'

const tools: LlmToolDefinition[] = [
  {
    name: 'echo',
    description: '回显',
    parameters: { type: 'object', properties: { text: { type: 'string' } } },
  },
]

function group(index: number, content = 'x'.repeat(20_000)): ChatRequestMessage[] {
  return [
    { role: 'user', content: `任务 ${index}` },
    {
      role: 'assistant',
      content: '',
      toolCalls: [{ id: `call-${index}`, name: 'echo', arguments: `{"n":${index}}` }],
    },
    { role: 'tool', content, toolCallId: `call-${index}` },
  ]
}

describe('contextBudget', () => {
  it('counts a tool schema, a current image and the output reserve exactly once at the window edge', () => {
    const messages: ChatRequestMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'system', content: 'facts' },
      { role: 'user', content: 'do', images: [{ mimeType: 'image/png', dataBase64: 'AA==' }] },
    ]
    const input = {
      messages,
      tools,
      protectedMessages: new Set(messages),
      memory: [{ role: 'system' as const, content: 'optional' }],
      countTokens: (text: string) => text.length,
      maxOutputTokens: 32,
      overflow: false,
    }
    const fixedTokens = 3 + 5 + 2 + 3 * 4 + 800
    const edge = fixedTokens + JSON.stringify(tools).length + 32
    expect(
      [edge - 1, edge, edge + 1].map(
        (contextWindow) => fitTaskRequest({ ...input, contextWindow }).fits,
      ),
    ).toEqual([false, true, true])
    expect(fitTaskRequest({ ...input, contextWindow: edge })).toMatchObject({
      messages,
      fixedTokens,
      historyTokens: 0,
      memoryTokens: 0,
      droppedMemoryTokens: 12,
    })
  })
  it('窗口未知时返回 undefined，保持旧字符路径', () => {
    expect(
      calculateHistoryTokenBudget({ contextWindow: 0, systemPrompt: 'sys', tools }),
    ).toBeUndefined()
  })

  it('已知窗口随 32k / 128k / 1M 增长，工具与系统提示从预算中扣除', () => {
    const budgets = [32_000, 128_000, 1_000_000].map((contextWindow) =>
      calculateHistoryTokenBudget({ contextWindow, systemPrompt: 's'.repeat(12_000), tools }),
    )
    expect(budgets).toEqual([...budgets].sort((a, b) => (a ?? 0) - (b ?? 0)))
    expect(budgets.every((value) => (value ?? 0) > 0)).toBe(true)
    const lean = calculateHistoryTokenBudget({
      contextWindow: 128_000,
      systemPrompt: 'sys',
      tools,
    })
    const heavy = calculateHistoryTokenBudget({
      contextWindow: 128_000,
      systemPrompt: 's'.repeat(30_000),
      tools: [{ ...tools[0]!, description: 'd'.repeat(30_000) }],
    })
    expect(heavy ?? 0).toBeLessThan(lean ?? 0)
  })

  it('只压旧工具组，最近 3 组、id 与配对数量不变，重复执行幂等', () => {
    const messages = [
      { role: 'system', content: 'sys' },
      ...Array.from({ length: 6 }, (_, index) => group(index)).flat(),
    ]
    const first = compactChatContext(messages, { maxTokens: 1_000, force: true })
    expect(first.compacted).toBe(true)
    expect(first.messages).toHaveLength(messages.length)
    expect(first.messages.slice(0, 1)).toEqual(messages.slice(0, 1))
    const oldTool = first.messages.find(
      (message) => message.role === 'tool' && message.toolCallId === 'call-0',
    )
    expect(oldTool?.content).toContain(TOOL_RESULT_COMPACT_MARKER)
    expect(oldTool?.content).toContain('原文见会话文件')
    for (const index of [3, 4, 5]) {
      const recent = first.messages.find(
        (message) => message.role === 'tool' && message.toolCallId === `call-${index}`,
      )
      expect(recent?.content).toBe('x'.repeat(20_000))
    }
    const pairs = first.messages.filter(
      (message) => message.role === 'assistant' || message.role === 'tool',
    )
    expect(pairs).toHaveLength(12)
    const second = compactChatContext(first.messages, { maxTokens: 1_000, force: true })
    expect(second.compacted).toBe(false)
    expect(second.messages).toEqual(first.messages)
  })

  it('阈值以内不触发；超大调用参数压成合法 JSON', () => {
    const small = [{ role: 'system', content: 'sys' }, ...group(1, 'hello')]
    expect(compactChatContext(small, { maxTokens: 100_000 }).compacted).toBe(false)

    const bigArgs = JSON.stringify({ text: 'z'.repeat(10_000) })
    const messages: ChatRequestMessage[] = [
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'a', name: 'echo', arguments: bigArgs }],
      },
      { role: 'tool', content: 'small', toolCallId: 'a' },
      ...Array.from({ length: 3 }, (_, index) => group(index + 2, 'tiny')).flat(),
    ]
    const result = compactChatContext(messages, { maxTokens: 1, force: true })
    const args = result.messages[0]?.toolCalls?.[0]?.arguments ?? ''
    expect(() => JSON.parse(args)).not.toThrow()
    expect(JSON.parse(args)[TOOL_ARGS_COMPACT_MARKER]).toBe(true)
    expect(chatMessagesTokens(result.messages)).toBeLessThan(chatMessagesTokens(messages))
  })

  it('集中识别常见上下文溢出措辞', () => {
    for (const text of [
      'context_length_exceeded',
      'maximum context length reached',
      'please reduce the length of the messages',
      'too many tokens',
    ]) {
      expect(looksLikeContextOverflow(text)).toBe(true)
    }
    expect(looksLikeContextOverflow('invalid api key')).toBe(false)
  })

  it('历史工具调用缺正文或参数时按空内容计量，裁剪也不抛错', () => {
    const malformed = [
      {
        role: 'assistant',
        toolCalls: [{ id: 'legacy', name: 'echo' }],
      },
      { role: 'tool', toolCallId: 'legacy', content: 'ok' },
    ] as unknown as ChatRequestMessage[]

    expect(chatMessagesTokens(malformed)).toBe(1)
    const result = compactChatContext(malformed, {
      maxTokens: 1,
      keepRecentGroups: 0,
      force: true,
    })
    expect(result.compacted).toBe(true)
    expect(result.messages[0]).toEqual(malformed[0])
    expect(result.messages[1]?.content).toContain(TOOL_RESULT_COMPACT_MARKER)
    expect(result.afterTokens).toBeGreaterThan(0)
  })
})
