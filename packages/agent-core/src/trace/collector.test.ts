import { describe, expect, it } from 'vitest'
import { AgentTraceCollector } from './collector.js'

function create(now: { value: number }): AgentTraceCollector {
  return new AgentTraceCollector(
    {
      requestId: 'req-1',
      sessionId: 's-1',
      origin: 'chat',
      model: 'gpt-test',
      providerId: 'p-1',
      startedAt: new Date(now.value).toISOString(),
    },
    () => now.value,
  )
}

describe('AgentTraceCollector', () => {
  it('汇总请求、轮次、工具、压缩与重试的完整元数据', () => {
    const now = { value: Date.parse('2026-12-23T01:00:00.000Z') }
    const collector = create(now)
    collector.recordHistoryCompaction({
      droppedMessages: 4,
      summaryChars: 120,
      persisted: true,
      summarizerFailed: false,
    })
    collector.recordUsage(0, { promptTokens: 100, completionTokens: 20, cachedTokens: 30 })
    collector.recordTool(0, {
      name: 'read_file',
      sensitivity: 'safe',
      isError: false,
      startedAt: '2026-12-23T01:00:00.100Z',
      endedAt: '2026-12-23T01:00:00.350Z',
      durationMs: 250,
    })
    collector.recordLoopEvent({
      type: 'compaction',
      scope: 'in-round',
      round: 0,
      beforeTokens: 900,
      afterTokens: 300,
    })
    collector.recordLoopEvent({
      type: 'retry',
      round: 0,
      kind: 'stream',
      reason: 'E_NETWORK',
    })
    collector.recordLoopEvent({
      type: 'round-end',
      round: 0,
      finishReason: 'tool_calls',
      durationMs: 420,
      usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
    })
    now.value += 500
    const record = collector.finish({ status: 'done' })

    expect(record).toMatchObject({
      version: 1,
      requestId: 'req-1',
      sessionId: 's-1',
      origin: 'chat',
      model: 'gpt-test',
      providerId: 'p-1',
      status: 'done',
      durationMs: 500,
    })
    expect(record.rounds).toEqual([
      {
        round: 0,
        promptTokens: 100,
        completionTokens: 20,
        cachedTokens: 30,
        finishReason: 'tool_calls',
        durationMs: 420,
        toolCalls: [
          {
            name: 'read_file',
            sensitivity: 'safe',
            isError: false,
            startedAt: '2026-12-23T01:00:00.100Z',
            endedAt: '2026-12-23T01:00:00.350Z',
            durationMs: 250,
          },
        ],
      },
    ])
    expect(record.compactions).toEqual([
      {
        scope: 'history',
        droppedMessages: 4,
        summaryChars: 120,
        persisted: true,
        summarizerFailed: false,
      },
      { scope: 'in-round', round: 0, beforeTokens: 900, afterTokens: 300 },
    ])
    expect(record.retries).toEqual([{ round: 0, kind: 'stream', reason: 'E_NETWORK' }])
  })

  it('错误消息压成单行并截断到 300 字符', () => {
    const now = { value: 0 }
    const collector = create(now)
    const record = collector.finish({
      status: 'error',
      error: { code: 'E_BAD_REQUEST', message: `bad\n${'x'.repeat(500)}` },
    })
    expect(record.error?.code).toBe('E_BAD_REQUEST')
    expect(record.error?.message).not.toContain('\n')
    expect(record.error?.message.length).toBeLessThanOrEqual(301)
  })

  it('终态携带暂停原因与截断标记，且不产生正文类字段', () => {
    const now = { value: 0 }
    const record = create(now).finish({
      status: 'paused',
      pendingReason: 'max-rounds',
      truncated: true,
    })
    expect(record.status).toBe('paused')
    expect(record.pendingReason).toBe('max-rounds')
    expect(record.truncated).toBe(true)
    expect(Object.keys(record)).not.toContain('text')
    expect(Object.keys(record)).not.toContain('messages')
  })
})
