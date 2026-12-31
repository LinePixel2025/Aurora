/**
 * runTool 效果账本接线测试（docs/06 §4.1.1，阶段 03 T03.3）。
 *
 * 用内存记录器替代真实追加日志，验证：
 * - 可核对写入：意图 → 快照绑定 → 开始 → 结果，且快照/开始失败时不写盘；
 * - 不可确认副作用：调用前已持久确认 start，结果落账；重复 start 被拒；
 * - 纯读取工具不写效果账本；
 * - 账本写失败时禁止启动（不执行可变更操作）；
 * - 同一逻辑步骤不能重复开始 / 已开始不得换尝试号重试；
 * - 副作用只发生一次（可核对写入与不可确认副作用）。
 */
import { describe, expect, it } from 'vitest'
import { runAgentLoop, type AgentLoopEvent } from './agentLoop.js'
import { ToolRegistry, type ToolResult } from '../tools/registry.js'
import { createFakeProvider } from '../testing/fakeProvider.js'
import type { NewMessage, StoredMessage } from '../session/types.js'
import type { EffectRecorder, EffectBeginInput } from '../jobs/recorder.js'
import type { EffectLogRecord, EffectSemantics } from '../jobs/effects.js'

function createRecorder() {
  const messages: StoredMessage[] = []
  let counter = 0
  return {
    messages,
    append: (message: NewMessage): Promise<StoredMessage> => {
      counter += 1
      const stored: StoredMessage = {
        id: `msg-${counter}`,
        role: message.role,
        content: message.content,
        createdAt: '2025-01-01T00:00:00.000Z',
        ...(message.toolCalls === undefined ? {} : { toolCalls: message.toolCalls }),
        ...(message.toolCallId === undefined ? {} : { toolCallId: message.toolCallId }),
      }
      messages.push(stored)
      return Promise.resolve(stored)
    },
    updateToolCall: (): Promise<void> => Promise.resolve(),
  }
}

async function drain(iterable: AsyncIterable<AgentLoopEvent>): Promise<AgentLoopEvent[]> {
  const events: AgentLoopEvent[] = []
  for await (const event of iterable) events.push(event)
  return events
}

/** 内存副作用记录器：记录每条日志，按状态机口径拒绝重复开始。 */
function createMemoryEffects() {
  const records: EffectLogRecord[] = []
  const starts = new Set<string>()
  let failOnIntent = false
  let failOnStart = false
  let failOnResult = false
  let nextAttempt = 1
  let instructionVersion = 'instr-1'
  const failures: string[] = []

  const recorder: EffectRecorder = {
    onEffectFailure(info) {
      failures.push(`${info.callId}:${info.reason}`)
    },
    async beginStep(input: EffectBeginInput) {
      if (failOnIntent) throw new Error('模拟意图写盘失败')
      const ref = {
        sessionId: 's1',
        jobId: 'job-1',
        instructionVersion,
        round: input.round,
        callId: input.callId,
        attempt: nextAttempt,
      }
      records.push({
        type: 'intent',
        ...ref,
        at: '2026-12-27T00:00:00.000Z',
        semantics: input.semantics,
        tool: input.tool,
        ...(input.expectedDigest === undefined ? {} : { expectedDigest: input.expectedDigest }),
      })
      const key = `${ref.instructionVersion}:${ref.round}:${ref.callId}`
      let started = false
      let finished = false
      return {
        get started() {
          return started
        },
        get finished() {
          return finished
        },
        async start(snapshot) {
          if (failOnStart) throw new Error('模拟开始写盘失败')
          if (started) throw new Error('同一逻辑步骤不能重复开始')
          if (starts.has(key)) throw new Error('同一逻辑步骤不能重复开始（已存在）')
          starts.add(key)
          if (snapshot !== undefined && snapshot.snapshotId !== '') {
            records.push({
              type: 'snapshot',
              ...ref,
              at: '2026-12-27T00:00:01.000Z',
              snapshotId: snapshot.snapshotId,
            })
          }
          records.push({ type: 'start', ...ref, at: '2026-12-27T00:00:02.000Z' })
          started = true
        },
        async finish(ok) {
          if (failOnResult) throw new Error('模拟结果写盘失败')
          records.push({
            type: 'result',
            ...ref,
            at: '2026-12-27T00:00:03.000Z',
            ok,
          })
          finished = true
        },
        async markUnknown() {
          records.push({
            type: 'reconcile',
            ...ref,
            at: '2026-12-27T00:00:04.000Z',
            outcome: 'unknown',
          })
        },
      }
    },
  }

  return {
    recorder,
    records,
    failures,
    setFailOnIntent(value: boolean) {
      failOnIntent = value
    },
    setFailOnStart(value: boolean) {
      failOnStart = value
    },
    setFailOnResult(value: boolean) {
      failOnResult = value
    },
    setAttempt(value: number) {
      nextAttempt = value
    },
    setInstructionVersion(value: string) {
      instructionVersion = value
    },
  }
}

function fakeWriteTool(name: string, semantics: EffectSemantics = 'verifiable-write') {
  let writes = 0
  return {
    get writes() {
      return writes
    },
    definition: {
      name,
      description: name,
      parameters: { type: 'object', properties: {} },
      effectSemantics: semantics,
      sensitivity: 'confirm' as const,
      execute: async (
        _input: unknown,
        ctx: { bindEffectStart?: (s: { snapshotId: string }) => Promise<boolean> },
      ): Promise<ToolResult> => {
        const allowed =
          ctx.bindEffectStart === undefined
            ? true
            : await ctx.bindEffectStart({ snapshotId: 'snap-1' })
        if (!allowed) return { content: '快照绑定失败，未写入', isError: true, summary: '绑定失败' }
        writes += 1
        return { content: '已写入 5 字节', summary: '写入 5 字节' }
      },
    },
  }
}

function baseOptions(tools: ToolRegistry, effects: EffectRecorder) {
  const rec = createRecorder()
  return {
    rec,
    options: {
      provider: createFakeProvider([
        {
          toolCalls: [
            { id: 'c1', name: 'write_file', arguments: '{"path":"a.txt","content":"hi"}' },
          ],
        },
        { text: '完成' },
      ]),
      model: 'm',
      systemPrompt: 'sys',
      userInput: 'x',
      history: [] as StoredMessage[],
      tools,
      sessionId: 's1',
      append: rec.append,
      updateToolCall: rec.updateToolCall,
      effects,
    },
  }
}

describe('runTool 效果账本接线', () => {
  it('blocks writes without the required writer', async () => {
    const tools = new ToolRegistry()
    const writer = fakeWriteTool('write_file')
    tools.register(writer.definition)
    const { options, rec } = baseOptions(tools, createMemoryEffects().recorder)
    const { effects: _effects, ...rest } = options
    await drain(runAgentLoop({ ...rest, requireEffects: true }))
    expect(writer.writes).toBe(0)
    expect(rec.messages.find((item) => item.role === 'tool')?.content).toContain('日志不可用')
  })

  it('可核对写入：意图 → 快照 → 开始 → 结果，副作用恰好一次', async () => {
    const tools = new ToolRegistry()
    const writer = fakeWriteTool('write_file')
    tools.register(writer.definition)
    const mem = createMemoryEffects()
    const { options } = baseOptions(tools, mem.recorder)
    await drain(runAgentLoop(options))
    expect(writer.writes).toBe(1)
    const types = mem.records.map((item) => item.type)
    expect(types).toEqual(['intent', 'snapshot', 'start', 'result'])
    const intent = mem.records[0]
    expect(intent?.type === 'intent' ? intent.expectedDigest : undefined).toMatch(/^sha256:/)
    const result = mem.records[3]
    expect(result?.type === 'result' ? result.ok : undefined).toBe(true)
  })

  it('快照/开始落账失败：不执行写盘，并如实报错', async () => {
    const tools = new ToolRegistry()
    const writer = fakeWriteTool('write_file')
    tools.register(writer.definition)
    const mem = createMemoryEffects()
    mem.setFailOnStart(true)
    const { options } = baseOptions(tools, mem.recorder)
    await drain(runAgentLoop(options))
    expect(writer.writes).toBe(0)
    // 只落了意图；没有 start / result
    expect(mem.records.map((item) => item.type)).toEqual(['intent'])
  })

  it('意图落账失败：禁止启动可变更工具，不产生副作用', async () => {
    const tools = new ToolRegistry()
    const writer = fakeWriteTool('write_file')
    tools.register(writer.definition)
    const mem = createMemoryEffects()
    mem.setFailOnIntent(true)
    const { options, rec } = baseOptions(tools, mem.recorder)
    await drain(runAgentLoop(options))
    expect(writer.writes).toBe(0)
    expect(mem.records).toEqual([])
    expect(rec.messages.some((item) => item.role === 'tool')).toBe(true)
    const toolMsg = rec.messages.find((item) => item.role === 'tool')
    expect(toolMsg?.content).toContain('未执行')
  })

  it('结果落账失败：不当作成功交付，提示需要核对', async () => {
    const tools = new ToolRegistry()
    const writer = fakeWriteTool('write_file')
    tools.register(writer.definition)
    const mem = createMemoryEffects()
    mem.setFailOnResult(true)
    const { options, rec } = baseOptions(tools, mem.recorder)
    const provider = createFakeProvider([
      {
        text: ['声称', '已完成'],
        toolCalls: ['c1', 'c2'].map((id) => ({
          id,
          name: 'write_file',
          arguments: '{"path":"doc.txt","content":"draft"}',
        })),
      },
      { text: '声称已完成' },
    ])
    const events = await drain(
      runAgentLoop({
        ...options,
        provider,
        completion: {
          assess: async () => {
            throw new Error('Unexpected verification before reconciliation')
          },
          reserveRepair: async () => {
            throw new Error('Unexpected repair before reconciliation')
          },
          commit: async () => {
            throw new Error('Unexpected delivery before reconciliation')
          },
        },
      }),
    )
    expect(events.at(-1)).toMatchObject({ type: 'done', pendingReason: 'needs-reconcile' })
    // 写入已发生（不可撤销），但返回给模型的工具结果必须是错误 / 需核对
    expect(writer.writes).toBe(1)
    expect(provider.calls).toHaveLength(1)
    expect(events.some((event) => event.type === 'text')).toBe(false)
    expect(
      rec.messages
        .filter((message) => message.role === 'tool')
        .map((message) => message.toolCallId),
    ).toEqual(['c1', 'c2'])
    const toolMsg = rec.messages.find((item) => item.role === 'tool')
    expect(toolMsg?.content).toContain('核对')
    expect(mem.failures).toContain('c1:result-write-failed')
  })

  it('不可确认副作用：调用前已持久确认 start，重复 start 不可能发生', async () => {
    const tools = new ToolRegistry()
    let commands = 0
    tools.register({
      name: 'run_command',
      description: 'cmd',
      parameters: { type: 'object', properties: {} },
      sensitivity: 'confirm',
      execute: async (): Promise<ToolResult> => {
        commands += 1
        return { content: 'ok', summary: 'ok' }
      },
    })
    const mem = createMemoryEffects()
    mem.setAttempt(1)
    const rec = createRecorder()
    await drain(
      runAgentLoop({
        provider: createFakeProvider([
          {
            toolCalls: [
              { id: 'c1', name: 'run_command', arguments: '{}' },
              { id: 'c2', name: 'run_command', arguments: '{}' },
            ],
          },
          { text: '完成' },
        ]),
        model: 'm',
        systemPrompt: 'sys',
        userInput: 'x',
        history: [],
        tools,
        sessionId: 's1',
        append: rec.append,
        updateToolCall: rec.updateToolCall,
        effects: mem.recorder,
      }),
    )
    // 用户明确要求同一动作两次：两次独立调用各自成步，计数恰为 2
    expect(commands).toBe(2)
    expect(mem.records.filter((item) => item.type === 'start')).toHaveLength(2)
    expect(mem.records.filter((item) => item.type === 'result')).toHaveLength(2)
    expect(new Set(mem.records.map((item) => item.callId))).toEqual(new Set(['c1', 'c2']))
  })

  it('纯读取工具不写效果账本', async () => {
    const tools = new ToolRegistry()
    tools.register({
      name: 'read_file',
      description: 'read',
      parameters: { type: 'object', properties: {} },
      execute: async (): Promise<ToolResult> => ({ content: '内容', summary: '读取' }),
    })
    const mem = createMemoryEffects()
    const rec = createRecorder()
    await drain(
      runAgentLoop({
        provider: createFakeProvider([
          { toolCalls: [{ id: 'c1', name: 'read_file', arguments: '{}' }] },
          { text: '完成' },
        ]),
        model: 'm',
        systemPrompt: 'sys',
        userInput: 'x',
        history: [],
        tools,
        sessionId: 's1',
        append: rec.append,
        updateToolCall: rec.updateToolCall,
        effects: mem.recorder,
      }),
    )
    expect(mem.records).toEqual([])
    expect(rec.messages.some((item) => item.role === 'tool')).toBe(true)
  })

  it('已开始的步骤不得换尝试号重试：transient 也不重试（副作用只一次）', async () => {
    const tools = new ToolRegistry()
    let calls = 0
    tools.register({
      name: 'flaky_opaque',
      description: 'flaky',
      parameters: { type: 'object', properties: {} },
      effectSemantics: 'opaque',
      idempotent: true,
      sensitivity: 'safe',
      execute: async (): Promise<ToolResult> => {
        calls += 1
        return { content: '临时失败', isError: true, errorKind: 'transient', sideEffects: false }
      },
    })
    const mem = createMemoryEffects()
    const rec = createRecorder()
    await drain(
      runAgentLoop({
        provider: createFakeProvider([
          { toolCalls: [{ id: 'c1', name: 'flaky_opaque', arguments: '{}' }] },
          { text: '完成' },
        ]),
        model: 'm',
        systemPrompt: 'sys',
        userInput: 'x',
        history: [],
        tools,
        sessionId: 's1',
        append: rec.append,
        updateToolCall: rec.updateToolCall,
        effects: mem.recorder,
      }),
    )
    expect(calls).toBe(1)
    expect(mem.records.filter((item) => item.type === 'start')).toHaveLength(1)
  })

  it('未注入记录器时行为与旧版一致（不落效果账本，正常执行）', async () => {
    const tools = new ToolRegistry()
    const writer = fakeWriteTool('write_file')
    tools.register(writer.definition)
    const rec = createRecorder()
    await drain(
      runAgentLoop({
        provider: createFakeProvider([
          { toolCalls: [{ id: 'c1', name: 'write_file', arguments: '{}' }] },
          { text: '完成' },
        ]),
        model: 'm',
        systemPrompt: 'sys',
        userInput: 'x',
        history: [],
        tools,
        sessionId: 's1',
        append: rec.append,
        updateToolCall: rec.updateToolCall,
      }),
    )
    expect(writer.writes).toBe(1)
  })

  it('新用户指令版本产生新步骤（同一工具与参数可再次执行）', async () => {
    const tools = new ToolRegistry()
    const writer = fakeWriteTool('write_file')
    tools.register(writer.definition)
    const mem = createMemoryEffects()
    const first = baseOptions(tools, mem.recorder)
    await drain(runAgentLoop(first.options))
    mem.setInstructionVersion('instr-2')
    const second = baseOptions(tools, mem.recorder)
    await drain(runAgentLoop(second.options))
    expect(writer.writes).toBe(2)
    const intents = mem.records.filter((item) => item.type === 'intent')
    expect(intents.map((item) => item.instructionVersion)).toEqual(['instr-1', 'instr-2'])
  })

  it('用户拒绝确认：不留下意图记录、不执行副作用', async () => {
    const tools = new ToolRegistry()
    const writer = fakeWriteTool('write_file')
    tools.register(writer.definition)
    const mem = createMemoryEffects()
    const rec = createRecorder()
    await drain(
      runAgentLoop({
        provider: createFakeProvider([
          {
            toolCalls: [
              { id: 'c1', name: 'write_file', arguments: '{"path":"a.txt","content":"hi"}' },
            ],
          },
          { text: '完成' },
        ]),
        model: 'm',
        systemPrompt: 'sys',
        userInput: 'x',
        history: [],
        tools,
        sessionId: 's1',
        confirmTool: async () => false,
        append: rec.append,
        updateToolCall: rec.updateToolCall,
        effects: mem.recorder,
      }),
    )
    expect(writer.writes).toBe(0)
    expect(mem.records).toEqual([])
    expect(mem.failures).toEqual([])
    const toolMsg = rec.messages.find((item) => item.role === 'tool')
    expect(toolMsg?.content).toContain('用户拒绝执行')
  })

  it('工具抛错 / 超时：已开始步骤记 reconcile(unknown) 进入待核对，而非断言失败未生效', async () => {
    const tools = new ToolRegistry()
    let calls = 0
    tools.register({
      name: 'boom',
      description: 'boom',
      parameters: { type: 'object', properties: {} },
      effectSemantics: 'opaque',
      sensitivity: 'safe',
      execute: async (): Promise<ToolResult> => {
        calls += 1
        throw new Error('模拟执行中异常')
      },
    })
    const mem = createMemoryEffects()
    const rec = createRecorder()
    const events = await drain(
      runAgentLoop({
        provider: createFakeProvider([
          {
            toolCalls: [
              { id: 'c1', name: 'boom', arguments: '{}' },
              { id: 'c2', name: 'boom', arguments: '{}' },
            ],
          },
          { text: '完成' },
        ]),
        model: 'm',
        systemPrompt: 'sys',
        userInput: 'x',
        history: [],
        tools,
        sessionId: 's1',
        append: rec.append,
        updateToolCall: rec.updateToolCall,
        effects: mem.recorder,
      }),
    )
    expect(events.at(-1)).toMatchObject({ type: 'done', pendingReason: 'needs-reconcile' })
    expect(calls).toBe(1)
    // 只有 intent → start → reconcile(unknown)，没有伪造 result(false)
    expect(mem.records.map((item) => item.type)).toEqual(['intent', 'start', 'reconcile'])
    const reconcile = mem.records[2]
    expect(reconcile?.type === 'reconcile' ? reconcile.outcome : undefined).toBe('unknown')
    const toolMsg = rec.messages.find((item) => item.role === 'tool')
    expect(toolMsg?.content).toContain('无法确定结果')
    expect(rec.messages.filter((item) => item.role === 'tool')).toHaveLength(2)
  })
})
