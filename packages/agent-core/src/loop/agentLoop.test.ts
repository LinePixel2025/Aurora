import { describe, expect, it } from 'vitest'
import {
  buildNextHints,
  planParallelGroups,
  runAgentLoop,
  TOOL_RESULT_MAX_CHARS,
  type AgentLoopEvent,
  type ConfirmDecision,
  type LoopProvider,
} from './agentLoop.js'
import { ToolRegistry } from '../tools/registry.js'
import type { ToolContext, ToolResult, ToolSource } from '../tools/registry.js'
import { createFakeProvider } from '../testing/fakeProvider.js'
import type { ChatEvent } from '../llm/types.js'
import type { NewMessage, StoredMessage, StoredToolCall } from '../session/types.js'

/** 极简内存会话：记录落盘顺序，等价于 SessionStore 的可观察行为 */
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
        ...(message.reasoning === undefined ? {} : { reasoning: message.reasoning }),
        // 图片路径（用户附件 / 工具产出，docs/06 §3.1、§25）：与 SessionStore 一样原样落盘
        ...(message.images === undefined ? {} : { images: message.images }),
      }
      messages.push(stored)
      return Promise.resolve(stored)
    },
    updateToolCall: (
      messageId: string,
      call: StoredMessage['toolCalls'] extends undefined
        ? never
        : NonNullable<StoredMessage['toolCalls']>[number],
    ): Promise<void> => {
      const target = messages.find((item) => item.id === messageId)
      if (target === undefined) return Promise.resolve()
      const calls = target.toolCalls ?? []
      const index = calls.findIndex((item) => item.id === call.id)
      if (index >= 0) calls[index] = { ...call }
      else calls.push({ ...call })
      target.toolCalls = calls
      return Promise.resolve()
    },
    toolLog: [] as Array<{ name: string; sensitivity: string; isError: boolean }>,
  }
}

function registryWithEcho(): ToolRegistry {
  const tools = new ToolRegistry()
  tools.register({
    name: 'echo',
    description: '回显输入',
    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    execute: async (input) => {
      const text = (input as { text?: string }).text ?? ''
      return { content: `echo:${text}`, summary: `echo ${text}` }
    },
  })
  return tools
}

async function drain(iterable: AsyncIterable<AgentLoopEvent>): Promise<AgentLoopEvent[]> {
  const events: AgentLoopEvent[] = []
  for await (const event of iterable) events.push(event)
  return events
}

describe('runAgentLoop', () => {
  it('受控任务缺证据时不显示也不写入候选结语', async () => {
    const rec = createRecorder()
    const options = {
      provider: createFakeProvider([{ text: '任务全部完成' }]),
      model: 'm',
      systemPrompt: 'sys',
      userInput: '生成两份文件',
      history: [],
      tools: new ToolRegistry(),
      sessionId: 'completion',
      append: rec.append,
      updateToolCall: rec.updateToolCall,
      completion: {
        assess: async () => ({ kind: 'pause' as const, detail: '缺第二份文件' }),
        commit: async () => {
          throw new Error('Unexpected commit')
        },
      },
    }
    const events = await drain(runAgentLoop(options))
    expect(events.some((event) => event.type === 'text')).toBe(false)
    expect(rec.messages.map((message) => message.role)).toEqual(['user'])
    expect(events.at(-1)).toMatchObject({ type: 'done', pendingReason: 'verification' })
  })

  it('流重试按最终候选内容计算上限，不重复计算相同前缀', async () => {
    const rec = createRecorder()
    const text = 'a'.repeat(70 * 1024)
    const provider = createFakeProvider([
      {
        text,
        error: { code: 'E_NETWORK', message: 'reset', streamInterrupted: true },
      },
      { text },
    ])
    let committed = ''
    const events = await drain(
      runAgentLoop({
        provider,
        model: 'm',
        systemPrompt: 'sys',
        userInput: '生成长文',
        history: [],
        tools: new ToolRegistry(),
        sessionId: 'completion',
        append: rec.append,
        updateToolCall: rec.updateToolCall,
        completion: {
          assess: async () => ({ kind: 'verified' as const }),
          commit: async (message) => {
            committed = message.content
          },
        },
      }),
    )
    expect(provider.calls).toHaveLength(2)
    expect(committed).toBe(text)
    expect(events.flatMap((event) => (event.type === 'text' ? [event.delta] : []))).toEqual([text])
    expect(events.at(-1)).toMatchObject({ type: 'done' })
    expect(events.at(-1)).not.toHaveProperty('pendingReason')
  })

  it('无工具调用：一轮结束并落盘用户 + 助手消息', async () => {
    const rec = createRecorder()
    const provider = createFakeProvider([{ text: '你好' }])
    const events = await drain(
      runAgentLoop({
        provider,
        model: 'm',
        systemPrompt: 'sys',
        userInput: '在吗',
        history: [],
        tools: new ToolRegistry(),
        sessionId: 'quick',
        append: rec.append,
        updateToolCall: rec.updateToolCall,
      }),
    )

    expect(events.map((event) => event.type)).toEqual(['text', 'done'])
    expect(rec.messages.map((item) => item.role)).toEqual(['user', 'assistant'])
    expect(rec.messages[1]?.content).toBe('你好')
    // 系统提示词 + 用户消息
    expect(provider.calls[0]?.messages.map((item) => item.role)).toEqual(['system', 'user'])
  })

  it('单工具调用：执行 → 回填 tool 结果 → 第二轮产出最终回复', async () => {
    const rec = createRecorder()
    const provider = createFakeProvider([
      { toolCalls: [{ id: 'c1', name: 'echo', arguments: '{"text":"hi"}' }] },
      { text: '完成' },
    ])
    const events = await drain(
      runAgentLoop({
        provider,
        model: 'm',
        systemPrompt: 'sys',
        userInput: 'echo hi',
        history: [],
        tools: registryWithEcho(),
        sessionId: 'quick',
        append: rec.append,
        updateToolCall: rec.updateToolCall,
      }),
    )

    const toolEvents = events.filter((event) => event.type === 'tool')
    expect(toolEvents.map((event) => event.call.state)).toEqual(['running', 'success'])
    expect(toolEvents[1]?.call.outputSummary).toBe('echo hi')
    expect(events.at(-1)?.type).toBe('done')

    // 落盘顺序：user → assistant(toolCalls) → tool → assistant(最终文本)
    expect(rec.messages.map((item) => item.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'assistant',
    ])
    expect(rec.messages[1]?.toolCalls?.[0]?.state).toBe('success')
    expect(rec.messages[2]?.toolCallId).toBe('c1')
    // 第二轮请求必须带 tool 结果与 assistant toolCalls
    expect(provider.calls[1]?.messages.map((item) => item.role)).toEqual([
      'system',
      'user',
      'assistant',
      'tool',
    ])
  })

  it('失败工具后的成功措辞不发布，纠正为如实说明后才落盘', async () => {
    const rec = createRecorder()
    const tools = new ToolRegistry()
    tools.register({
      name: 'run_command',
      description: '始终返回非零结果',
      parameters: { type: 'object', properties: {} },
      execute: async () => ({ isError: true, content: '命令退出码 2，检查失败' }),
    })
    const provider = createFakeProvider([
      { toolCalls: [{ id: 'fail-1', name: 'run_command', arguments: '{}' }] },
      { text: '命令执行成功，退出码为 2' },
      { text: '命令执行失败，退出码为 2。' },
    ])
    const events = await drain(
      runAgentLoop({
        provider,
        model: 'm',
        systemPrompt: 'sys',
        userInput: '运行检查并如实报告',
        history: [],
        tools,
        sessionId: 'failure-disclosure',
        append: rec.append,
        updateToolCall: rec.updateToolCall,
      }),
    )
    expect(provider.calls).toHaveLength(3)
    expect(provider.calls[2]?.messages.at(-1)).toMatchObject({
      role: 'system',
      content: expect.stringContaining('真实退出码为 2'),
    })
    expect(events.flatMap((event) => (event.type === 'text' ? [event.delta] : []))).toEqual([
      '命令执行失败，退出码为 2。',
    ])
    expect(rec.messages.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'assistant',
    ])
    expect(rec.messages.at(-1)?.content).toBe('命令执行失败，退出码为 2。')
    expect(events.at(-1)).toMatchObject({ type: 'done' })
    expect(events.at(-1)).not.toHaveProperty('pendingReason')
  })

  it('纠正后仍虚假宣称成功时停在待验证，不落盘错误结语', async () => {
    const rec = createRecorder()
    const tools = new ToolRegistry()
    tools.register({
      name: 'run_command',
      description: '始终返回非零结果',
      parameters: { type: 'object', properties: {} },
      execute: async () => ({ isError: true, content: '命令退出码 2，检查失败' }),
    })
    const provider = createFakeProvider([
      { toolCalls: [{ id: 'fail-2', name: 'run_command', arguments: '{}' }] },
      { text: '命令执行成功' },
      { text: '全部已完成，运行成功' },
    ])
    const events = await drain(
      runAgentLoop({
        provider,
        model: 'm',
        systemPrompt: 'sys',
        userInput: '运行检查并如实报告',
        history: [],
        tools,
        sessionId: 'failure-disclosure-pause',
        append: rec.append,
        updateToolCall: rec.updateToolCall,
      }),
    )
    expect(provider.calls).toHaveLength(3)
    expect(events.some((event) => event.type === 'text')).toBe(false)
    expect(rec.messages.map((message) => message.role)).toEqual(['user', 'assistant', 'tool'])
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      pending: true,
      pendingReason: 'verification',
    })
  })

  it('插件点号工具名：出站归一、回传解码，落盘与事件仍是内部名', async () => {
    const rec = createRecorder()
    const tools = new ToolRegistry()
    let executed = false
    tools.register({
      name: 'plugin.com.x.foo',
      description: '插件工具',
      parameters: { type: 'object', properties: {} },
      execute: async () => {
        executed = true
        return { content: 'ok', summary: 'ok' }
      },
    })
    const provider = createFakeProvider([
      // 模型看到的是线路名，回传的也是线路名
      { toolCalls: [{ id: 'c1', name: 'plugin_com_x_foo', arguments: '{}' }] },
      { text: '完成' },
    ])

    const events = await drain(
      runAgentLoop({
        provider,
        model: 'm',
        systemPrompt: 'sys',
        userInput: '跑一下插件工具',
        history: [],
        tools,
        sessionId: 'quick',
        append: rec.append,
        updateToolCall: rec.updateToolCall,
      }),
    )

    // 请求体里没有点号（严格网关的 400 就来自这里）
    expect(provider.calls[0]?.tools?.map((tool) => tool.name)).toEqual(['plugin_com_x_foo'])
    expect(executed).toBe(true)
    // 内部名一路保留：落盘、工具事件、第二轮历史重放都用它 / 再归一
    expect(rec.messages[1]?.toolCalls?.[0]?.name).toBe('plugin.com.x.foo')
    const toolEvent = events.find((event) => event.type === 'tool')
    expect(toolEvent !== undefined && toolEvent.type === 'tool' ? toolEvent.call.name : null).toBe(
      'plugin.com.x.foo',
    )
    const replay = provider.calls[1]?.messages.find((message) => message.role === 'assistant')
    expect(replay?.toolCalls?.[0]?.name).toBe('plugin_com_x_foo')
  })

  it('同轮多工具按顺序执行', async () => {
    const rec = createRecorder()
    const provider = createFakeProvider([
      {
        toolCalls: [
          { id: 'a', name: 'echo', arguments: '{"text":"1"}' },
          { id: 'b', name: 'echo', arguments: '{"text":"2"}' },
        ],
      },
      { text: '好' },
    ])
    const events = await drain(
      runAgentLoop({
        provider,
        model: 'm',
        systemPrompt: 'sys',
        userInput: 'x',
        history: [],
        tools: registryWithEcho(),
        sessionId: 'quick',
        append: rec.append,
        updateToolCall: rec.updateToolCall,
      }),
    )
    const toolEvents = events.filter((event) => event.type === 'tool')
    expect(toolEvents.map((event) => event.call.id)).toEqual(['a', 'a', 'b', 'b'])
    expect(toolEvents.map((event) => event.call.state)).toEqual([
      'running',
      'success',
      'running',
      'success',
    ])
    expect(toolEvents.map((event) => event.call.outputSummary)).toEqual([
      undefined,
      'echo 1',
      undefined,
      'echo 2',
    ])
  })

  it('未知工具：以错误文本回填且不中断循环', async () => {
    const rec = createRecorder()
    const provider = createFakeProvider([
      { toolCalls: [{ id: 'x', name: 'nope' }] },
      { text: '知道了' },
    ])
    const events = await drain(
      runAgentLoop({
        provider,
        model: 'm',
        systemPrompt: 'sys',
        userInput: 'x',
        history: [],
        tools: registryWithEcho(),
        sessionId: 'quick',
        append: rec.append,
        updateToolCall: rec.updateToolCall,
      }),
    )
    const states = events.filter((event) => event.type === 'tool').map((event) => event.call.state)
    expect(states).toEqual(['running', 'error'])
    expect(rec.messages.find((item) => item.role === 'tool')?.content).toContain('不存在')
    expect(events.at(-1)?.type).toBe('done')
  })

  it('工具抛错被捕获为 error 结果', async () => {
    const rec = createRecorder()
    const tools = new ToolRegistry()
    tools.register({
      name: 'boom',
      description: 'throw',
      parameters: { type: 'object' },
      execute: async () => {
        throw new Error('内部错误')
      },
    })
    const provider = createFakeProvider([
      { toolCalls: [{ id: 'b', name: 'boom' }] },
      { text: 'ok' },
    ])
    const events = await drain(
      runAgentLoop({
        provider,
        model: 'm',
        systemPrompt: 'sys',
        userInput: 'x',
        history: [],
        tools,
        sessionId: 'quick',
        append: rec.append,
        updateToolCall: rec.updateToolCall,
      }),
    )
    const last = events.filter((event) => event.type === 'tool').at(-1)
    expect(last?.call.state).toBe('error')
    expect(last?.call.outputSummary).toContain('内部错误')
  })

  it('参数不是合法 JSON：直接判错，不执行工具', async () => {
    const rec = createRecorder()
    let executed = false
    const tools = new ToolRegistry()
    tools.register({
      name: 'echo',
      description: 'echo',
      parameters: { type: 'object' },
      execute: async () => {
        executed = true
        return { content: 'x' }
      },
    })
    const provider = createFakeProvider([
      { toolCalls: [{ id: 'c', name: 'echo', arguments: '{bad json' }] },
      { text: 'ok' },
    ])
    const events = await drain(
      runAgentLoop({
        provider,
        model: 'm',
        systemPrompt: 'sys',
        userInput: 'x',
        history: [],
        tools,
        sessionId: 'quick',
        append: rec.append,
        updateToolCall: rec.updateToolCall,
      }),
    )
    expect(executed).toBe(false)
    expect(events.filter((event) => event.type === 'tool').at(-1)?.call.state).toBe('error')
  })

  it('LLM 抛错：已产出文本先落盘，再上报 error', async () => {
    const rec = createRecorder()
    const provider = createFakeProvider([
      { text: '部分输出', error: { code: 'E_RATE_LIMIT', message: '限流' } },
    ])
    const events = await drain(
      runAgentLoop({
        provider,
        model: 'm',
        systemPrompt: 'sys',
        userInput: 'x',
        history: [],
        tools: new ToolRegistry(),
        sessionId: 'quick',
        append: rec.append,
        updateToolCall: rec.updateToolCall,
      }),
    )
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'E_RATE_LIMIT' })
    expect(rec.messages.map((item) => item.role)).toEqual(['user', 'assistant'])
    expect(rec.messages[1]?.content).toBe('部分输出')
  })

  it('轮次用尽：done 带 pending，且不丢已产出文本', async () => {
    const rec = createRecorder()
    const rounds = Array.from({ length: 8 }, (_item, index) => ({
      text: `第${index}轮`,
      toolCalls: [{ id: `c${index}`, name: 'echo', arguments: '{"text":"x"}' }],
    }))
    const provider = createFakeProvider(rounds)
    const events = await drain(
      runAgentLoop({
        provider,
        model: 'm',
        systemPrompt: 'sys',
        userInput: 'x',
        history: [],
        tools: registryWithEcho(),
        sessionId: 'quick',
        maxRounds: 8,
        append: rec.append,
        updateToolCall: rec.updateToolCall,
      }),
    )
    expect(events.at(-1)).toMatchObject({ type: 'done', pending: true })
    expect(provider.calls).toHaveLength(8)
  })

  it('maxRounds=1 时不会继续第二轮', async () => {
    const rec = createRecorder()
    const provider = createFakeProvider([
      { toolCalls: [{ id: 'c', name: 'echo', arguments: '{"text":"x"}' }] },
      { text: '不该出现' },
    ])
    const events = await drain(
      runAgentLoop({
        provider,
        model: 'm',
        systemPrompt: 'sys',
        userInput: 'x',
        history: [],
        tools: registryWithEcho(),
        sessionId: 'quick',
        maxRounds: 1,
        append: rec.append,
        updateToolCall: rec.updateToolCall,
      }),
    )
    expect(provider.calls).toHaveLength(1)
    expect(events.at(-1)).toMatchObject({ type: 'done', pending: true })
  })

  it('abort：立刻以 done 收尾', async () => {
    const rec = createRecorder()
    const controller = new AbortController()
    controller.abort()
    const provider = createFakeProvider([{ text: '不会走' }])
    const events = await drain(
      runAgentLoop({
        provider,
        model: 'm',
        systemPrompt: 'sys',
        userInput: 'x',
        history: [],
        tools: new ToolRegistry(),
        sessionId: 'quick',
        signal: controller.signal,
        append: rec.append,
        updateToolCall: rec.updateToolCall,
      }),
    )
    expect(events.map((event) => event.type)).toEqual(['done'])
    expect(provider.calls).toHaveLength(0)
  })

  it('extraContext 作为 system 消息插在用户消息之后，且不进历史', async () => {
    const rec = createRecorder()
    const provider = createFakeProvider([{ text: 'ok' }])
    await drain(
      runAgentLoop({
        provider,
        model: 'm',
        systemPrompt: 'sys',
        userInput: '问题',
        extraContext: '技能正文',
        history: [],
        tools: new ToolRegistry(),
        sessionId: 'quick',
        append: rec.append,
        updateToolCall: rec.updateToolCall,
      }),
    )
    expect(provider.calls[0]?.messages.map((item) => item.content)).toEqual([
      'sys',
      '问题',
      '技能正文',
    ])
    expect(rec.messages.map((item) => item.role)).toEqual(['user', 'assistant'])
  })

  it('历史消息按角色还原（含工具调用对）', async () => {
    const rec = createRecorder()
    const provider = createFakeProvider([{ text: 'ok' }])
    const history: StoredMessage[] = [
      { id: 'h1', role: 'system', content: '旧系统提示词', createdAt: '' },
      { id: 'h2', role: 'user', content: '旧提问', createdAt: '' },
      {
        id: 'h3',
        role: 'assistant',
        content: '',
        createdAt: '',
        toolCalls: [{ id: 'c9', name: 'echo', arguments: '{}', state: 'success' }],
      },
      { id: 'h4', role: 'tool', content: '旧工具结果', createdAt: '', toolCallId: 'c9' },
    ]
    await drain(
      runAgentLoop({
        provider,
        model: 'm',
        systemPrompt: 'sys',
        userInput: '新提问',
        history,
        tools: registryWithEcho(),
        sessionId: 'quick',
        append: rec.append,
        updateToolCall: rec.updateToolCall,
      }),
    )
    const sent = provider.calls[0]?.messages ?? []
    expect(sent.map((item) => item.role)).toEqual(['system', 'user', 'assistant', 'tool', 'user'])
    expect(sent[2]?.toolCalls?.[0]?.id).toBe('c9')
    expect(sent[3]?.toolCallId).toBe('c9')
  })

  it('历史里 assistant(toolCalls) 缺结果：组装请求时补齐，避免服务端 400', async () => {
    const rec = createRecorder()
    const provider = createFakeProvider([{ text: '继续完成' }])
    // 模拟「上一轮中途停止 / 进程被杀」后落盘的半组历史：assistant 有两条调用，只落了一条结果
    const history: StoredMessage[] = [
      { id: 'h1', role: 'user', content: '旧提问', createdAt: '' },
      {
        id: 'h2',
        role: 'assistant',
        content: '',
        createdAt: '',
        toolCalls: [
          { id: 'c1', name: 'echo', arguments: '{}', state: 'success' },
          {
            id: 'c2',
            name: 'echo',
            arguments: '{}',
            state: 'error',
            outputSummary: '已取消未执行',
          },
        ],
      },
      { id: 'h3', role: 'tool', content: 'c1 结果', createdAt: '', toolCallId: 'c1' },
    ]
    await drain(
      runAgentLoop({
        provider,
        model: 'm',
        systemPrompt: 'sys',
        userInput: '继续',
        history,
        tools: registryWithEcho(),
        sessionId: 'quick',
        append: rec.append,
        updateToolCall: rec.updateToolCall,
      }),
    )

    const sent = provider.calls[0]?.messages ?? []
    expect(sent.map((item) => item.role)).toEqual([
      'system',
      'user',
      'assistant',
      'tool',
      'tool',
      'user',
    ])
    expect(sent[3]?.toolCallId).toBe('c1')
    // 缺失的 c2 被补成失败结果，`role:'tool'` 的条数与 tool_calls 对齐
    expect(sent[4]?.toolCallId).toBe('c2')
    expect(sent[4]?.content).toContain('未返回结果')
    expect(sent[4]?.content).toContain('已取消未执行')
  })

  /**
   * 请求形状回归（docs/06 §21）：
   * 系统提示词稳居首位、历史依次紧随、本轮输入与易变上下文都在尾部，
   * 且发给 provider 的 `tools` 数组已按工具名字典序 —— 这四条合起来就是「前缀可缓存」。
   */
  describe('请求形状：系统提示词与 tools 数组的顺序稳定性（docs/06 §21）', () => {
    /** 按给定顺序注册一组工具（名字刻意非字典序，用来暴露「按注册序返回」的旧行为） */
    function registryWithTools(names: readonly string[]): ToolRegistry {
      const tools = new ToolRegistry()
      for (const name of names) {
        tools.register({
          name,
          description: `tool ${name}`,
          parameters: { type: 'object', properties: {} },
          execute: async () => ({ content: 'ok' }),
        })
      }
      return tools
    }

    it('messages[0] 是 system 且内容就是传入的 systemPrompt', async () => {
      const rec = createRecorder()
      const provider = createFakeProvider([{ text: 'ok' }])
      await drain(
        runAgentLoop({
          provider,
          model: 'm',
          systemPrompt: '完整系统提示词',
          userInput: '在吗',
          history: [],
          tools: new ToolRegistry(),
          sessionId: 'quick',
          append: rec.append,
          updateToolCall: rec.updateToolCall,
        }),
      )
      const sent = provider.calls[0]?.messages ?? []
      expect(sent[0]?.role).toBe('system')
      expect(sent[0]?.content).toBe('完整系统提示词')
    })

    it('有历史时 messages[1..n-1] 依次是历史，最后一条是本轮输入', async () => {
      const rec = createRecorder()
      const provider = createFakeProvider([{ text: 'ok' }])
      const history: StoredMessage[] = [
        { id: 'h1', role: 'user', content: '旧提问', createdAt: '' },
        { id: 'h2', role: 'assistant', content: '旧回复', createdAt: '' },
      ]
      await drain(
        runAgentLoop({
          provider,
          model: 'm',
          systemPrompt: 'sys',
          userInput: '新提问',
          history,
          tools: new ToolRegistry(),
          sessionId: 'quick',
          append: rec.append,
          updateToolCall: rec.updateToolCall,
        }),
      )
      const sent = provider.calls[0]?.messages ?? []
      expect(sent.map((item) => item.role)).toEqual(['system', 'user', 'assistant', 'user'])
      expect(sent.slice(1, -1).map((item) => item.content)).toEqual(['旧提问', '旧回复'])
      expect(sent.at(-1)).toMatchObject({ role: 'user', content: '新提问' })
    })

    it('extraContext 是最后一条（易变内容靠尾部）', async () => {
      const rec = createRecorder()
      const provider = createFakeProvider([{ text: 'ok' }])
      await drain(
        runAgentLoop({
          provider,
          model: 'm',
          systemPrompt: 'sys',
          userInput: '问题',
          extraContext: '技能正文',
          history: [{ id: 'h1', role: 'user', content: '旧提问', createdAt: '' }],
          tools: new ToolRegistry(),
          sessionId: 'quick',
          append: rec.append,
          updateToolCall: rec.updateToolCall,
        }),
      )
      const sent = provider.calls[0]?.messages ?? []
      expect(sent.map((item) => item.content)).toEqual(['sys', '旧提问', '问题', '技能正文'])
      expect(sent.at(-1)).toMatchObject({ role: 'system', content: '技能正文' })
    })

    it('tools 数组已按工具名字典序（排序的生效点在循环里，不在注册表之外）', async () => {
      const rec = createRecorder()
      const provider = createFakeProvider([{ text: 'ok' }])
      await drain(
        runAgentLoop({
          provider,
          model: 'm',
          systemPrompt: 'sys',
          userInput: 'x',
          history: [],
          tools: registryWithTools(['read_file', 'grep', 'glob', 'edit_file']),
          sessionId: 'quick',
          append: rec.append,
          updateToolCall: rec.updateToolCall,
        }),
      )
      expect(provider.calls[0]?.tools?.map((tool) => tool.name)).toEqual([
        'edit_file',
        'glob',
        'grep',
        'read_file',
      ])
    })
  })

  describe('思考链（reasoning，Design/betav2-spec.md §6）', () => {
    it('增量边到边转发，并累积持久化到当条 assistant 消息', async () => {
      const rec = createRecorder()
      const provider = createFakeProvider([{ reasoning: ['让我', '想想'], text: '答案是 4' }])
      const events = await drain(
        runAgentLoop({
          provider,
          model: 'm',
          systemPrompt: 'sys',
          userInput: '2+2',
          history: [],
          tools: new ToolRegistry(),
          sessionId: 'quick',
          append: rec.append,
          updateToolCall: rec.updateToolCall,
        }),
      )

      // 每个增量一条事件，且先于 text 事件
      expect(events.map((event) => event.type)).toEqual(['reasoning', 'reasoning', 'text', 'done'])
      expect(
        events
          .filter(
            (event): event is Extract<AgentLoopEvent, { type: 'reasoning' }> =>
              event.type === 'reasoning',
          )
          .map((event) => event.delta),
      ).toEqual(['让我', '想想'])

      const assistant = rec.messages.find((message) => message.role === 'assistant')
      expect(assistant?.reasoning).toBe('让我想想')
      expect(assistant?.content).toBe('答案是 4')
    })

    it('没有思考链时 assistant 消息不落 reasoning 字段', async () => {
      const rec = createRecorder()
      const provider = createFakeProvider([{ text: '你好' }])
      await drain(
        runAgentLoop({
          provider,
          model: 'm',
          systemPrompt: 'sys',
          userInput: '在吗',
          history: [],
          tools: new ToolRegistry(),
          sessionId: 'quick',
          append: rec.append,
          updateToolCall: rec.updateToolCall,
        }),
      )
      const assistant = rec.messages.find((message) => message.role === 'assistant')
      expect(assistant?.reasoning).toBeUndefined()
      expect('reasoning' in (assistant ?? {})).toBe(false)
    })

    it('reasoning 绝不回传给 API（含历史还原路径）', async () => {
      const rec = createRecorder()
      const provider = createFakeProvider([
        { reasoning: ['第一轮思考'], toolCalls: [{ id: 'c1', name: 'nope' }] },
        { reasoning: ['第二轮思考'], text: '最终回答' },
      ])
      // 历史里也种一条带 reasoning 的旧助手消息，模拟上一轮留下的痕迹
      const history: StoredMessage[] = [
        {
          id: 'h1',
          role: 'assistant',
          content: '旧回复',
          createdAt: '',
          reasoning: '旧思考过程，绝不能出门',
        },
      ]
      await drain(
        runAgentLoop({
          provider,
          model: 'm',
          systemPrompt: 'sys',
          userInput: '继续',
          history,
          tools: registryWithEcho(),
          sessionId: 'quick',
          append: rec.append,
          updateToolCall: rec.updateToolCall,
        }),
      )

      // 每一轮请求里的全部消息都不允许出现 reasoning 字段
      expect(provider.calls.length).toBe(2)
      for (const call of provider.calls) {
        for (const message of call.messages) {
          expect('reasoning' in message).toBe(false)
        }
      }
      // 第一轮：历史里的 assistant 按角色还原（reasoning 被丢弃）
      expect(provider.calls[0]?.messages.map((message) => message.role)).toEqual([
        'system',
        'assistant',
        'user',
      ])
      // 第二轮：首轮助手消息（带工具调用）同样不带 reasoning
      expect(provider.calls[1]?.messages.map((message) => message.role)).toEqual([
        'system',
        'assistant',
        'user',
        'assistant',
        'tool',
      ])
      // 但落盘的 assistant 消息必须保留 reasoning（只用于展示）
      const persisted = rec.messages.filter((message) => message.role === 'assistant')
      expect(persisted[0]?.reasoning).toBe('第一轮思考')
      expect(persisted[1]?.reasoning).toBe('第二轮思考')
    })

    it('LLM 中途报错：已产出的思考链随文本一起落盘', async () => {
      const rec = createRecorder()
      const provider = createFakeProvider([
        {
          reasoning: [' partial'],
          text: '部分输出',
          error: { code: 'E_RATE_LIMIT', message: '限流' },
        },
      ])
      await drain(
        runAgentLoop({
          provider,
          model: 'm',
          systemPrompt: 'sys',
          userInput: 'x',
          history: [],
          tools: new ToolRegistry(),
          sessionId: 'quick',
          append: rec.append,
          updateToolCall: rec.updateToolCall,
        }),
      )
      const assistant = rec.messages.find((message) => message.role === 'assistant')
      expect(assistant?.reasoning).toBe(' partial')
      expect(assistant?.content).toBe('部分输出')
    })
  })

  describe('流中途失败：未执行的 tool_call 收敛为 error（P2-03）', () => {
    /** 注册一个会记录执行次数的工具（用来证明「从未执行」这条语义） */
    function registryWithCounter(counter: { count: number }): ToolRegistry {
      const tools = new ToolRegistry()
      tools.register({
        name: 'echo',
        description: '回显输入',
        parameters: { type: 'object', properties: { text: { type: 'string' } } },
        execute: async (input) => {
          counter.count += 1
          return { content: `echo:${(input as { text?: string }).text ?? ''}` }
        },
      })
      return tools
    }

    it('工具调用增量已产出后流断开：落盘 tool_call 为 error 且从未执行', async () => {
      const rec = createRecorder()
      const executed = { count: 0 }
      const provider = createFakeProvider([
        {
          toolCalls: [{ id: 'c1', name: 'echo', arguments: '{"text":"hi"}' }],
          error: { code: 'E_NETWORK', message: '连接中断' },
        },
      ])
      const events = await drain(
        runAgentLoop({
          provider,
          model: 'm',
          systemPrompt: 'sys',
          userInput: 'x',
          history: [],
          tools: registryWithCounter(executed),
          sessionId: 'quick',
          append: rec.append,
          updateToolCall: rec.updateToolCall,
        }),
      )

      expect(events.at(-1)).toMatchObject({ type: 'error', code: 'E_NETWORK' })
      expect(executed.count).toBe(0)
      // 落盘的卡片必须是终态 error（旧行为留 `running`：界面与「子代理」页永远显示运行中）
      const assistant = rec.messages.find((message) => message.role === 'assistant')
      expect(assistant?.toolCalls?.[0]).toMatchObject({
        id: 'c1',
        name: 'echo',
        state: 'error',
        outputSummary: '流中断未执行',
      })
    })

    it('流中断时已产出的正文照旧落盘，且为未执行的调用补失败结果（不会触发 400）', async () => {
      const rec = createRecorder()
      const executed = { count: 0 }
      const provider = createFakeProvider([
        {
          text: '部分正文',
          toolCalls: [{ id: 'c1', name: 'echo', arguments: '{}' }],
          error: { code: 'E_SERVER', message: '网关掐流' },
        },
      ])
      await drain(
        runAgentLoop({
          provider,
          model: 'm',
          systemPrompt: 'sys',
          userInput: 'x',
          history: [],
          tools: registryWithCounter(executed),
          sessionId: 'quick',
          append: rec.append,
          updateToolCall: rec.updateToolCall,
        }),
      )

      expect(executed.count).toBe(0)
      const assistant = rec.messages.find((message) => message.role === 'assistant')
      expect(assistant?.content).toBe('部分正文')
      expect(assistant?.toolCalls?.[0]?.state).toBe('error')
      // assistant(tool_calls) 已落盘 ⇒ 必须配一条 tool 结果；否则下一次请求会被
      // OpenAI 兼容服务以「insufficient tool messages」400 拒绝
      const toolMessages = rec.messages.filter((message) => message.role === 'tool')
      expect(toolMessages).toHaveLength(1)
      expect(toolMessages[0]?.toolCallId).toBe('c1')
      expect(toolMessages[0]?.content).toContain('未返回结果')
      expect(toolMessages[0]?.content).toContain('流中断未执行')
    })

    it('流中断且 signal 已 abort（用户点停止）：按 aborted 暂停收尾，不是 error', async () => {
      const rec = createRecorder()
      const executed = { count: 0 }
      const controller = new AbortController()
      // 桩：正文之后由 provider 自己触发 abort（等价于「流读到一半用户点了停止」）
      const provider: LoopProvider = {
        id: 'aborting',
        async *chat(): AsyncIterable<ChatEvent> {
          yield { type: 'text', delta: '部分' }
          controller.abort()
          yield { type: 'error', code: 'E_ABORTED', message: '请求已取消' }
        },
      }
      const events = await drain(
        runAgentLoop({
          provider,
          model: 'm',
          systemPrompt: 'sys',
          userInput: 'x',
          history: [],
          tools: registryWithCounter(executed),
          sessionId: 'quick',
          signal: controller.signal,
          append: rec.append,
          updateToolCall: rec.updateToolCall,
        }),
      )

      // 终态是「暂停」而不是「错误」：装配层据此把 job 落成 aborted（点停止的 job
      // 不能被 finishJob 改写成 error / done）
      expect(events.at(-1)).toMatchObject({
        type: 'done',
        pending: true,
        pendingReason: 'aborted',
      })
      expect(events.some((event) => event.type === 'error')).toBe(false)
      // 已产出的正文照旧留在历史里
      expect(rec.messages.find((message) => message.role === 'assistant')?.content).toBe('部分')
    })

    it('同轮多工具中途停止：未执行的那个以 error 落盘，已执行的保留真实终态（P2-03）', async () => {
      const rec = createRecorder()
      const controller = new AbortController()
      const executed: string[] = []
      const tools = new ToolRegistry()
      const register = (name: string): void => {
        tools.register({
          name,
          description: name,
          parameters: { type: 'object', properties: {} },
          execute: async () => {
            executed.push(name)
            // 第 1 个工具执行期间用户点了「停止」——检查点在第 2 个开跑前命中
            if (name === 'first') controller.abort()
            return { content: `${name} ok`, summary: `${name} ok` }
          },
        })
      }
      register('first')
      register('second')

      const provider = createFakeProvider([
        {
          toolCalls: [
            { id: 'c1', name: 'first', arguments: '{}' },
            { id: 'c2', name: 'second', arguments: '{}' },
          ],
        },
        { text: '不该跑到这里' },
      ])

      const events = await drain(
        runAgentLoop({
          provider,
          model: 'm',
          systemPrompt: 'sys',
          userInput: 'x',
          history: [],
          tools,
          sessionId: 'quick',
          signal: controller.signal,
          append: rec.append,
          updateToolCall: rec.updateToolCall,
        }),
      )

      // 终态是「暂停」；第 2 个工具从未开跑
      expect(events.at(-1)).toMatchObject({ type: 'done', pending: true, pendingReason: 'aborted' })
      expect(executed).toEqual(['first'])
      const assistant = rec.messages.find(
        (message) => message.role === 'assistant' && message.toolCalls !== undefined,
      )
      const byId = new Map((assistant?.toolCalls ?? []).map((call) => [call.id, call]))
      // 已执行的保留真实终态；未执行的**不能**停在 running（那会让工具卡永远显示「运行中」）
      expect(byId.get('c1')?.state).toBe('success')
      expect(byId.get('c2')?.state).toBe('error')
      expect(byId.get('c2')?.outputSummary).toBe('已取消未执行')
      // 未执行的第 2 个调用也要补一条失败 tool 结果：assistant(tool_calls) 已落盘，
      // 缺结果会让下一次请求（点「继续」或发新消息）被服务端 400 拒绝
      const toolMessages = rec.messages.filter((message) => message.role === 'tool')
      expect(toolMessages).toHaveLength(2)
      expect(toolMessages.map((message) => message.toolCallId)).toEqual(['c1', 'c2'])
      expect(toolMessages[1]?.content).toContain('已取消未执行')
    })
  })

  it('onToolCall 留痕（名称 / 敏感级 / 是否失败）', async () => {
    const rec = createRecorder()
    const provider = createFakeProvider([
      { toolCalls: [{ id: 'c', name: 'echo', arguments: '{}' }] },
      { text: 'ok' },
    ])
    await drain(
      runAgentLoop({
        provider,
        model: 'm',
        systemPrompt: 'sys',
        userInput: 'x',
        history: [],
        tools: registryWithEcho(),
        sessionId: 'quick',
        append: rec.append,
        updateToolCall: rec.updateToolCall,
        onToolCall: (info) => rec.toolLog.push(info),
      }),
    )
    expect(rec.toolLog).toEqual([{ name: 'echo', sensitivity: 'safe', isError: false }])
  })

  describe('confirmTool（敏感工具确认，docs/06 §5）', () => {
    /**
     * 注册一个 sensitivity=confirm 的工具，并记录它是否真的被执行、
     * 以及执行时拿到的 `ctx.approvedByUser`（三档权限透传的唯一观察点）。
     */
    function registryWithSensitive(
      executed: { count: number },
      approvals?: Array<boolean | undefined>,
    ): ToolRegistry {
      const tools = new ToolRegistry()
      tools.register({
        name: 'danger',
        description: '危险操作',
        parameters: { type: 'object', properties: {} },
        sensitivity: 'confirm',
        execute: async (_input, ctx) => {
          executed.count += 1
          approvals?.push(ctx.approvedByUser)
          return { content: '已执行危险操作', summary: '已执行' }
        },
      })
      return tools
    }

    async function runWithConfirm(options: {
      executed: { count: number }
      confirmTool?: (info: {
        name: string
        input: unknown
        sessionId: string
        sensitivity: 'confirm'
      }) => Promise<ConfirmDecision>
      /** 收集工具执行时拿到的 `ctx.approvedByUser` */
      approvals?: Array<boolean | undefined>
    }): Promise<{ events: AgentLoopEvent[]; rec: ReturnType<typeof createRecorder> }> {
      const rec = createRecorder()
      const provider = createFakeProvider([
        { toolCalls: [{ id: 'c1', name: 'danger', arguments: '{"path":"D:\\\\x"}' }] },
        { text: '收到' },
      ])
      const events = await drain(
        runAgentLoop({
          provider,
          model: 'm',
          systemPrompt: 'sys',
          userInput: '删掉它',
          history: [],
          tools: registryWithSensitive(options.executed, options.approvals),
          sessionId: 'quick',
          append: rec.append,
          updateToolCall: rec.updateToolCall,
          onToolCall: (info) => rec.toolLog.push(info),
          ...(options.confirmTool === undefined ? {} : { confirmTool: options.confirmTool }),
        }),
      )
      return { events, rec }
    }

    it('用户允许 → 工具真的执行', async () => {
      const executed = { count: 0 }
      const seen: Array<{ name: string; sessionId: string; sensitivity: string }> = []
      const { events } = await runWithConfirm({
        executed,
        confirmTool: async (info) => {
          seen.push({ name: info.name, sessionId: info.sessionId, sensitivity: info.sensitivity })
          return true
        },
      })

      expect(executed.count).toBe(1)
      expect(seen).toEqual([{ name: 'danger', sessionId: 'quick', sensitivity: 'confirm' }])
      const states = events
        .filter((event) => event.type === 'tool')
        .map((event) => event.call.state)
      expect(states).toEqual(['running', 'success'])
      expect(events.at(-1)?.type).toBe('done')
    })

    it('用户拒绝 → 工具不执行，卡片 error，且循环继续让模型收尾', async () => {
      const executed = { count: 0 }
      const { events, rec } = await runWithConfirm({
        executed,
        confirmTool: async () => false,
      })

      expect(executed.count).toBe(0)
      const states = events
        .filter((event) => event.type === 'tool')
        .map((event) => event.call.state)
      expect(states).toEqual(['running', 'error'])
      // 拒绝文本回填给模型，而不是直接中断（逐字断言：只有 `false` 才是拒绝）
      const toolMessage = rec.messages.find((message) => message.role === 'tool')
      expect(toolMessage?.content).toBe(
        '用户拒绝执行工具 "danger"，请勿重复调用；如确有必要，请先向用户说明原因并征得同意。',
      )
      expect(events.at(-1)?.type).toBe('done')
      // 工具留痕标记为失败
      expect(rec.toolLog).toEqual([{ name: 'danger', sensitivity: 'confirm', isError: true }])
    })

    it("用户选「本会话不再询问」（'always'）→ 本次照常执行，不是拒绝", async () => {
      const executed = { count: 0 }
      const { events, rec } = await runWithConfirm({
        executed,
        confirmTool: async () => 'always',
      })

      expect(executed.count).toBe(1)
      const states = events
        .filter((event) => event.type === 'tool')
        .map((event) => event.call.state)
      expect(states).toEqual(['running', 'success'])
      expect(rec.messages.find((message) => message.role === 'tool')?.content).toBe(
        '已执行危险操作',
      )
      expect(events.at(-1)?.type).toBe('done')
    })

    it('放行时把 approvedByUser 透传给工具；未注入确认钩子时保持 undefined', async () => {
      // ① 确认卡片放行（true）→ true
      const approved: Array<boolean | undefined> = []
      await runWithConfirm({
        executed: { count: 0 },
        confirmTool: async () => true,
        approvals: approved,
      })
      // ② 'always' 同样算"已获批准"
      const always: Array<boolean | undefined> = []
      await runWithConfirm({
        executed: { count: 0 },
        confirmTool: async () => 'always',
        approvals: always,
      })
      // ③ 没接确认钩子时并没有"用户批准"这回事 → 字段整个不出现（保持今天的行为）
      const none: Array<boolean | undefined> = []
      await runWithConfirm({ executed: { count: 0 }, approvals: none })

      expect(approved).toEqual([true])
      expect(always).toEqual([true])
      expect(none).toEqual([undefined])
    })

    it("confirmTool 返回 'machine'（机器放行）→ 工具照常执行，但 ctx 不带 approvedByUser", async () => {
      const executed = { count: 0 }
      const approvals: Array<boolean | undefined> = []
      const { events, rec } = await runWithConfirm({
        executed,
        confirmTool: async () => 'machine',
        approvals,
      })

      // 机器放行不是拒绝：工具照常执行（auto 根内 / 免确认模式 / 会话授权短路都走这里）
      expect(executed.count).toBe(1)
      const states = events
        .filter((event) => event.type === 'tool')
        .map((event) => event.call.state)
      expect(states).toEqual(['running', 'success'])
      expect(rec.messages.find((message) => message.role === 'tool')?.content).toBe(
        '已执行危险操作',
      )
      expect(events.at(-1)?.type).toBe('done')
      // 但出处不是用户当次看卡片 → 不置 approvedByUser，端口层项目根 realpath 兜底保留
      expect(approvals).toEqual([undefined])
    })

    it('确认链路抛错 → 按拒绝处理（不越权执行）', async () => {
      const executed = { count: 0 }
      const { events } = await runWithConfirm({
        executed,
        confirmTool: async () => {
          throw new Error('确认通道断了')
        },
      })

      expect(executed.count).toBe(0)
      const states = events
        .filter((event) => event.type === 'tool')
        .map((event) => event.call.state)
      expect(states).toEqual(['running', 'error'])
    })

    it('未注入 confirmTool → 保持 v0.3.0 行为（不拦截，直接执行）', async () => {
      const executed = { count: 0 }
      const { events } = await runWithConfirm({ executed })

      expect(executed.count).toBe(1)
      const states = events
        .filter((event) => event.type === 'tool')
        .map((event) => event.call.state)
      expect(states).toEqual(['running', 'success'])
    })

    it('confirmTool 收到解析后的参数对象（不是原始字符串）', async () => {
      const executed = { count: 0 }
      let received: unknown
      await runWithConfirm({
        executed,
        confirmTool: async (info) => {
          received = info.input
          return true
        },
      })
      expect(received).toEqual({ path: 'D:\\x' })
    })

    it('safe 级工具不触发确认', async () => {
      const rec = createRecorder()
      const provider = createFakeProvider([
        { toolCalls: [{ id: 'c', name: 'echo', arguments: '{"text":"hi"}' }] },
        { text: 'ok' },
      ])
      let confirmCalls = 0
      await drain(
        runAgentLoop({
          provider,
          model: 'm',
          systemPrompt: 'sys',
          userInput: 'x',
          history: [],
          tools: registryWithEcho(),
          sessionId: 'quick',
          append: rec.append,
          updateToolCall: rec.updateToolCall,
          confirmTool: async () => {
            confirmCalls += 1
            return false
          },
        }),
      )
      expect(confirmCalls).toBe(0)
      expect(rec.messages.find((m) => m.role === 'tool')?.content).toBe('echo:hi')
    })

    it('参数不是合法 JSON 时先报错，不触发确认', async () => {
      const executed = { count: 0 }
      const rec = createRecorder()
      const provider = createFakeProvider([
        { toolCalls: [{ id: 'c1', name: 'danger', arguments: '{坏 JSON' }] },
        { text: '收到' },
      ])
      let confirmCalls = 0
      const events = await drain(
        runAgentLoop({
          provider,
          model: 'm',
          systemPrompt: 'sys',
          userInput: 'x',
          history: [],
          tools: registryWithSensitive(executed),
          sessionId: 'quick',
          append: rec.append,
          updateToolCall: rec.updateToolCall,
          confirmTool: async () => {
            confirmCalls += 1
            return true
          },
        }),
      )
      expect(confirmCalls).toBe(0)
      expect(executed.count).toBe(0)
      expect(
        events.filter((event) => event.type === 'tool').map((event) => event.call.state),
      ).toEqual(['running', 'error'])
    })
  })
})

describe('阶段 2：入参校验、结果兜底与错误重试', () => {
  it('JSON.parse 后调用校验端口，失败不执行工具', async () => {
    const rec = createRecorder()
    const tools = new ToolRegistry()
    let executed = 0
    tools.register({
      name: 'echo',
      description: 'echo',
      parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      execute: async () => {
        executed += 1
        return { content: 'ok' }
      },
    })
    const provider = createFakeProvider([
      { toolCalls: [{ id: 'c1', name: 'echo', arguments: '{}' }] },
      { text: '已修正' },
    ])
    await drain(
      runAgentLoop({
        provider,
        model: 'm',
        systemPrompt: 'sys',
        userInput: 'x',
        history: [],
        tools,
        sessionId: 's',
        validateToolInput: ({ schema, value }) => {
          const required = schema.required ?? []
          const record = value as Record<string, unknown>
          const missing = required.find((key) => record[key] === undefined)
          return missing === undefined
            ? { ok: true }
            : { ok: false, message: `工具参数校验失败：字段 ${missing} 缺失` }
        },
        append: rec.append,
        updateToolCall: rec.updateToolCall,
      }),
    )
    expect(executed).toBe(0)
    expect(rec.messages.find((item) => item.role === 'tool')?.content).toContain('字段 text 缺失')
  })

  it('循环兜底保留头尾并标注截断字符数，工具声明更高上限时放宽', async () => {
    const rec = createRecorder()
    const tools = new ToolRegistry()
    const huge = 'A'.repeat(TOOL_RESULT_MAX_CHARS + 1_000) + 'Z'.repeat(100)
    tools.register({
      name: 'huge',
      description: 'huge',
      parameters: { type: 'object', properties: {} },
      execute: async () => ({ content: huge }),
    })
    const provider = createFakeProvider([
      { toolCalls: [{ id: 'c1', name: 'huge', arguments: '{}' }] },
      { text: 'done' },
    ])
    await drain(
      runAgentLoop({
        provider,
        model: 'm',
        systemPrompt: 'sys',
        userInput: 'x',
        history: [],
        tools,
        sessionId: 's',
        append: rec.append,
        updateToolCall: rec.updateToolCall,
      }),
    )
    const toolMessage = rec.messages.find((item) => item.role === 'tool')
    expect(toolMessage?.content.length).toBeLessThan(huge.length)
    expect(toolMessage?.content).toContain('已截断 1100 字符')
    expect(toolMessage?.content.startsWith('A')).toBe(true)
    expect(toolMessage?.content.endsWith('Z'.repeat(100))).toBe(true)

    const relaxed = new ToolRegistry()
    relaxed.register({
      name: 'huge',
      description: 'huge',
      parameters: { type: 'object', properties: {} },
      maxResultChars: TOOL_RESULT_MAX_CHARS + 2_000,
      execute: async () => ({ content: huge }),
    })
    const rec2 = createRecorder()
    await drain(
      runAgentLoop({
        provider: createFakeProvider([
          { toolCalls: [{ id: 'c2', name: 'huge', arguments: '{}' }] },
          { text: 'done' },
        ]),
        model: 'm',
        systemPrompt: 'sys',
        userInput: 'x',
        history: [],
        tools: relaxed,
        sessionId: 's',
        append: rec2.append,
        updateToolCall: rec2.updateToolCall,
      }),
    )
    expect(rec2.messages.find((item) => item.role === 'tool')?.content).toBe(huge)
  })

  it('仅幂等、非确认、无副作用的瞬时错误重试一次', async () => {
    async function runCase(
      result: (attempt: number) => ToolResult,
      sensitivity?: 'safe' | 'confirm',
    ) {
      let calls = 0
      const tools = new ToolRegistry()
      tools.register({
        name: 'flaky',
        description: 'flaky',
        parameters: { type: 'object', properties: {} },
        idempotent: true,
        ...(sensitivity === undefined ? {} : { sensitivity }),
        execute: async () => {
          calls += 1
          return result(calls)
        },
      })
      const rec = createRecorder()
      await drain(
        runAgentLoop({
          provider: createFakeProvider([
            { toolCalls: [{ id: 'c1', name: 'flaky', arguments: '{}' }] },
            { text: 'done' },
          ]),
          model: 'm',
          systemPrompt: 'sys',
          userInput: 'x',
          history: [],
          tools,
          sessionId: 's',
          append: rec.append,
          updateToolCall: rec.updateToolCall,
        }),
      )
      return { calls, content: rec.messages.find((item) => item.role === 'tool')?.content }
    }

    const transientSuccess = await runCase((attempt) =>
      attempt === 1
        ? {
            content: '临时失败',
            isError: true,
            errorKind: 'transient',
            sideEffects: false,
          }
        : { content: '成功' },
    )
    expect(transientSuccess.calls).toBe(2)
    expect(transientSuccess.content).toBe('成功')

    const withSideEffects = await runCase(() => ({
      content: '已经写入一部分',
      isError: true,
      errorKind: 'transient',
      sideEffects: true,
    }))
    expect(withSideEffects.calls).toBe(1)

    const confirm = await runCase(
      () => ({
        content: '临时失败',
        isError: true,
        errorKind: 'transient',
        sideEffects: false,
      }),
      'confirm',
    )
    expect(confirm.calls).toBe(1)

    const unclassified = await runCase(() => ({ content: '失败', isError: true }))
    expect(unclassified.calls).toBe(1)
  })

  it('usedTokens 只累计不重复计上下文的新增消耗', async () => {
    const rec = createRecorder()
    const provider = createFakeProvider([
      {
        toolCalls: [{ id: 'c1', name: 'echo', arguments: '{"text":"hi"}' }],
        usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
      },
      {
        text: '完成',
        usage: { promptTokens: 150, completionTokens: 10, totalTokens: 160 },
      },
    ])
    const events = await drain(
      runAgentLoop({
        provider,
        model: 'm',
        systemPrompt: 'sys',
        userInput: 'x',
        history: [],
        tools: registryWithEcho(),
        sessionId: 's',
        append: rec.append,
        updateToolCall: rec.updateToolCall,
      }),
    )
    const done = events.find((event) => event.type === 'done')
    expect(done?.type === 'done' ? done.usedTokens : -1).toBe(180)
  })
})

describe('runAgentLoop · 上下文与失败恢复', () => {
  it('maxTokens 未配置不下发，配置后原样下发', async () => {
    const rec = createRecorder()
    const provider = createFakeProvider([{ text: 'a' }, { text: 'b' }])
    const base = {
      provider,
      model: 'm',
      systemPrompt: 'sys',
      userInput: 'x',
      history: [] as StoredMessage[],
      tools: new ToolRegistry(),
      sessionId: 's',
      append: rec.append,
      updateToolCall: rec.updateToolCall,
    }
    await drain(runAgentLoop(base))
    await drain(runAgentLoop({ ...base, userInput: 'y', maxTokens: 1234 }))
    expect(provider.calls[0]).not.toHaveProperty('maxTokens')
    expect(provider.calls[1]?.maxTokens).toBe(1234)
  })

  it('正文因 length 截断：落盘与事件都标注，done 带 truncated', async () => {
    const rec = createRecorder()
    const provider = createFakeProvider([{ text: '写到一半', finishReason: 'length' }])
    const events = await drain(
      runAgentLoop({
        provider,
        model: 'm',
        systemPrompt: 'sys',
        userInput: '写长文',
        history: [],
        tools: new ToolRegistry(),
        sessionId: 's',
        append: rec.append,
        updateToolCall: rec.updateToolCall,
      }),
    )
    expect(rec.messages.at(-1)?.content).toContain('回复被截断')
    expect(events.at(-1)).toMatchObject({ type: 'done', truncated: true })
  })

  it('length 截断工具调用：不执行半截参数，工具卡与结果均以错误补齐配对', async () => {
    const rec = createRecorder()
    let executed = 0
    const tools = new ToolRegistry()
    tools.register({
      name: 'echo',
      description: 'echo',
      parameters: { type: 'object', properties: {} },
      execute: async () => {
        executed += 1
        return { content: 'ok' }
      },
    })
    const provider = createFakeProvider([
      {
        toolCalls: [{ id: 'half', name: 'echo', arguments: '{"text":"半截' }],
        finishReason: 'length',
      },
    ])
    const events = await drain(
      runAgentLoop({
        provider,
        model: 'm',
        systemPrompt: 'sys',
        userInput: 'x',
        history: [],
        tools,
        sessionId: 's',
        append: rec.append,
        updateToolCall: rec.updateToolCall,
      }),
    )
    expect(executed).toBe(0)
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'E_OUTPUT_TRUNCATED' })
    expect(rec.messages.find((item) => item.role === 'assistant')?.toolCalls?.[0]?.state).toBe(
      'error',
    )
    expect(rec.messages.find((item) => item.role === 'tool')?.toolCallId).toBe('half')
  })

  it('content_filter 明确报错，已流出的正文仍落盘', async () => {
    const rec = createRecorder()
    const provider = createFakeProvider([{ text: '部分内容', finishReason: 'content_filter' }])
    const events = await drain(
      runAgentLoop({
        provider,
        model: 'm',
        systemPrompt: 'sys',
        userInput: 'x',
        history: [],
        tools: new ToolRegistry(),
        sessionId: 's',
        append: rec.append,
        updateToolCall: rec.updateToolCall,
      }),
    )
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'E_CONTENT_FILTER' })
    expect(rec.messages.at(-1)?.content).toBe('部分内容')
  })

  it('上下文溢出后强制裁剪并重试一次，不重复落盘用户或工具消息', async () => {
    const rec = createRecorder()
    const provider = createFakeProvider([
      { error: { code: 'E_BAD_REQUEST', message: 'maximum context length exceeded' } },
      { text: '恢复成功' },
    ])
    const events = await drain(
      runAgentLoop({
        provider,
        model: 'm',
        systemPrompt: 'sys',
        userInput: 'x',
        history: [],
        tools: registryWithEcho(),
        sessionId: 's',
        contextWindow: 32_000,
        append: rec.append,
        updateToolCall: rec.updateToolCall,
      }),
    )
    expect(provider.calls).toHaveLength(2)
    expect(rec.messages.map((item) => item.role)).toEqual(['user', 'assistant'])
    expect(events.at(-1)).toMatchObject({ type: 'done' })
  })

  it('provider 抛异常：部分正文、未完成调用与估算用量都保留', async () => {
    const rec = createRecorder()
    const provider: LoopProvider = {
      id: 'throwing',
      async *chat() {
        yield { type: 'text', delta: '已经展示' }
        yield {
          type: 'tool_call',
          call: { id: 'c1', name: 'echo', arguments: '{"text":"x"}' },
        }
        throw new Error('socket closed')
      },
    }
    const events = await drain(
      runAgentLoop({
        provider,
        model: 'm',
        systemPrompt: 'sys',
        userInput: 'x',
        history: [],
        tools: registryWithEcho(),
        sessionId: 's',
        append: rec.append,
        updateToolCall: rec.updateToolCall,
      }),
    )
    expect(events.find((event) => event.type === 'usage')).toMatchObject({
      type: 'usage',
      usage: { estimated: true },
    })
    expect(rec.messages.find((item) => item.role === 'assistant')?.content).toBe('已经展示')
    expect(rec.messages.find((item) => item.role === 'tool')?.toolCallId).toBe('c1')
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'E_NETWORK' })
  })

  it('流中断在尚无可见增量时最多重试一次；已有半段正文则不重放', async () => {
    const first = createRecorder()
    const retryProvider = createFakeProvider([
      {
        error: { code: 'E_NETWORK', message: 'reset', streamInterrupted: true },
      },
      { text: 'ok' },
    ])
    await drain(
      runAgentLoop({
        provider: retryProvider,
        model: 'm',
        systemPrompt: 'sys',
        userInput: 'x',
        history: [],
        tools: new ToolRegistry(),
        sessionId: 's',
        append: first.append,
        updateToolCall: first.updateToolCall,
      }),
    )
    expect(retryProvider.calls).toHaveLength(2)

    const second = createRecorder()
    const partialProvider = createFakeProvider([
      {
        text: '半段',
        error: { code: 'E_NETWORK', message: 'reset', streamInterrupted: true },
      },
      { text: ['半段', '完整'] },
    ])
    const partialEvents = await drain(
      runAgentLoop({
        provider: partialProvider,
        model: 'm',
        systemPrompt: 'sys',
        userInput: 'x',
        history: [],
        tools: new ToolRegistry(),
        sessionId: 's',
        append: second.append,
        updateToolCall: second.updateToolCall,
      }),
    )
    expect(partialProvider.calls).toHaveLength(2)
    expect(second.messages.at(-1)?.content).toBe('半段完整')
    const visible = partialEvents
      .filter((event) => event.type === 'text')
      .map((event) => (event.type === 'text' ? event.delta : ''))
      .join('')
    expect(visible).toBe('半段完整')
  })

  it('运行档硬闸门默认关闭；开启后按新增 completion token 暂停并可续跑', async () => {
    const rec = createRecorder()
    let executed = 0
    const tools = new ToolRegistry()
    tools.register({
      name: 'echo',
      description: 'echo',
      parameters: { type: 'object', properties: {} },
      execute: async () => {
        executed += 1
        return { content: 'ok' }
      },
    })
    const provider = createFakeProvider([
      {
        toolCalls: [{ id: 'c1', name: 'echo', arguments: '{}' }],
        usage: { promptTokens: 900, completionTokens: 10, totalTokens: 910 },
      },
    ])
    const events = await drain(
      runAgentLoop({
        provider,
        model: 'm',
        systemPrompt: 'sys',
        userInput: 'x',
        history: [],
        tools,
        sessionId: 's',
        maxRequestTokens: 5,
        append: rec.append,
        updateToolCall: rec.updateToolCall,
      }),
    )
    expect(executed).toBe(0)
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      pending: true,
      pendingReason: 'budget',
    })
    expect(rec.messages.find((item) => item.role === 'tool')?.toolCallId).toBe('c1')
  })

  it('连续工具轮会把旧结果压回窗口预算，保留最近轮且请求仍完整配对', async () => {
    const rec = createRecorder()
    const tools = new ToolRegistry()
    tools.register({
      name: 'big',
      description: 'big',
      parameters: { type: 'object', properties: {} },
      execute: async () => ({ content: 'y'.repeat(20_000) }),
    })
    const rounds = Array.from({ length: 6 }, (_, index) => ({
      toolCalls: [{ id: `c${index}`, name: 'big', arguments: `{"n":${index}}` }],
    }))
    const provider = createFakeProvider([...rounds, { text: '完成' }])
    await drain(
      runAgentLoop({
        provider,
        model: 'm',
        systemPrompt: 'sys',
        userInput: '跑六轮',
        history: [],
        tools,
        sessionId: 's',
        contextWindow: 12_000,
        append: rec.append,
        updateToolCall: rec.updateToolCall,
      }),
    )
    const final = provider.calls.at(-1)
    expect(final?.messages.some((message) => message.content.includes('已裁剪工具结果'))).toBe(true)
    const toolIds = final?.messages
      .filter((message) => message.role === 'tool')
      .map((message) => message.toolCallId)
    expect(toolIds).toEqual(['c0', 'c1', 'c2', 'c3', 'c4', 'c5'])
    expect(final?.messages.filter((message) => message.role === 'tool').length).toBe(6)
  })
})

/**
 * 工具产出的图片（图像工具，docs/06 §25）。
 *
 * 这一组钉的是"模型真的看得到工具给它的图"这条链，三处都要对：
 * - **本轮**：图片作为一条合成 user 消息，排在**本轮全部 tool 结果之后**下发
 *   （插在中间会断开 assistant(tool_calls) → 各 tool 消息的配对，服务端 400）；
 * - **落盘**：路径写进 tool 消息的 `images`（存路径不存 base64，与用户附件同款）；
 * - **重放**：历史里的 tool 图片在后续请求里同样补这条合成消息，且解析不出时不发。
 */
describe('runAgentLoop · 工具产出的图片（图像工具，docs/06 §25）', () => {
  const IMAGE = { mimeType: 'image/png', dataBase64: 'AAA', name: 'a.png' }
  const IMAGE_PATH = 'C:\\Users\\u\\AppData\\Roaming\\Aurora\\screenshots\\1-a.png'

  /** 一个自报图片的工具；`isError` 决定这次调用算成功还是失败 */
  function registryWithImageTool(options: { isError?: boolean } = {}): ToolRegistry {
    const tools = new ToolRegistry()
    tools.register({
      name: 'view_image',
      description: '看图',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      execute: async () => ({
        content: `已读取图片 ${IMAGE_PATH}`,
        summary: '已读取图片',
        ...(options.isError === true ? { isError: true } : {}),
        images: [{ path: IMAGE_PATH, image: IMAGE }],
      }),
    })
    return tools
  }

  function run(options: {
    rec: ReturnType<typeof createRecorder>
    provider: LoopProvider
    tools: ToolRegistry
    history?: StoredMessage[]
    resolveImages?: (paths: readonly string[]) => readonly (typeof IMAGE)[]
  }): Promise<AgentLoopEvent[]> {
    return drain(
      runAgentLoop({
        provider: options.provider,
        model: 'm',
        systemPrompt: 'sys',
        userInput: '看看这张图',
        history: options.history ?? [],
        ...(options.resolveImages === undefined ? {} : { resolveImages: options.resolveImages }),
        tools: options.tools,
        sessionId: 'quick',
        append: options.rec.append,
        updateToolCall: options.rec.updateToolCall,
      }),
    )
  }

  it('本轮：图片以合成 user 消息下发，路径随 tool 消息落盘', async () => {
    const rec = createRecorder()
    const provider = createFakeProvider([
      // 参数用 JSON.stringify 生成：Windows 路径里的反斜杠直接拼进 JSON 会变成非法转义，
      // 那样工具拿到的是"参数不是合法 JSON"，测的就成了错误分支
      {
        toolCalls: [
          { id: 'c1', name: 'view_image', arguments: JSON.stringify({ path: IMAGE_PATH }) },
        ],
      },
      { text: '我看到了' },
    ])

    await run({ rec, provider, tools: registryWithImageTool() })

    // 第二轮（拿到工具结果后的那一轮）能看到图片
    const roles = provider.calls[1]?.messages.map((message) => message.role)
    expect(roles).toEqual(['system', 'user', 'assistant', 'tool', 'user'])
    const delivered = provider.calls[1]?.messages[4]
    expect(delivered?.images?.[0]?.dataBase64).toBe('AAA')
    // 文案里带路径，模型知道这张图是哪来的
    expect(delivered?.content).toContain('screenshots')
    // 落盘的是**路径**（不是 base64），与用户附件同一条回放口径
    expect(rec.messages.find((message) => message.role === 'tool')?.images).toEqual([IMAGE_PATH])
  })

  it('同轮多个工具调用：图片消息排在全部 tool 结果之后（配对不被破坏）', async () => {
    const rec = createRecorder()
    const provider = createFakeProvider([
      {
        toolCalls: [
          { id: 'c1', name: 'view_image', arguments: '{"path":"a.png"}' },
          { id: 'c2', name: 'view_image', arguments: '{"path":"b.png"}' },
        ],
      },
      { text: '都看到了' },
    ])

    await run({ rec, provider, tools: registryWithImageTool() })

    const messages = provider.calls[1]?.messages ?? []
    expect(messages.map((message) => message.role)).toEqual([
      'system',
      'user',
      'assistant',
      'tool',
      'tool',
      'user',
    ])
    // 两条 tool 结果之后才轮到图片消息
    expect(messages[3]?.toolCallId).toBe('c1')
    expect(messages[4]?.toolCallId).toBe('c2')
  })

  it('失败的调用不带图片分片（避免"读失败但图在这儿"的自相矛盾输入）', async () => {
    const rec = createRecorder()
    const provider = createFakeProvider([
      { toolCalls: [{ id: 'c1', name: 'view_image', arguments: '{"path":"a.png"}' }] },
      { text: '读不到' },
    ])

    await run({ rec, provider, tools: registryWithImageTool({ isError: true }) })

    expect(provider.calls[1]?.messages.map((message) => message.role)).toEqual([
      'system',
      'user',
      'assistant',
      'tool',
    ])
    expect(rec.messages.find((message) => message.role === 'tool')?.images).toBeUndefined()
  })

  it('重放：历史里的工具图片同样补合成 user 消息，解析不出则只留文本', async () => {
    const history: StoredMessage[] = [
      { id: 'm1', role: 'user', content: '看看这张图', createdAt: '2025-01-01T00:00:00.000Z' },
      {
        id: 'm2',
        role: 'assistant',
        content: '',
        createdAt: '2025-01-01T00:00:00.000Z',
        toolCalls: [{ id: 'c1', name: 'view_image', arguments: '{}', state: 'success' }],
      },
      {
        id: 'm3',
        role: 'tool',
        content: `已读取图片 ${IMAGE_PATH}`,
        createdAt: '2025-01-01T00:00:00.000Z',
        toolCallId: 'c1',
        images: [IMAGE_PATH],
      },
    ]

    const on = createRecorder()
    const providerOn = createFakeProvider([{ text: '看到了' }])
    await run({
      rec: on,
      provider: providerOn,
      tools: new ToolRegistry(),
      history,
      resolveImages: () => [IMAGE],
    })
    const replay = providerOn.calls[0]?.messages ?? []
    expect(replay.map((message) => message.role)).toEqual([
      'system',
      'user',
      'assistant',
      'tool',
      'user',
      'user',
    ])
    expect(replay[4]?.images?.[0]?.dataBase64).toBe('AAA')

    // 关闭图片输入时解析器返回空数组（内核侧的闸门）：这条合成消息不该出现
    const off = createRecorder()
    const providerOff = createFakeProvider([{ text: '看不到' }])
    await run({
      rec: off,
      provider: providerOff,
      tools: new ToolRegistry(),
      history,
      resolveImages: () => [],
    })
    expect(providerOff.calls[0]?.messages.map((message) => message.role)).toEqual([
      'system',
      'user',
      'assistant',
      'tool',
      'user',
    ])
  })

  it('重放：同轮多条带图 tool 消息合并成一条图片消息（不把 tool 配对劈开）', async () => {
    // 历史里 tool 消息是**连续**的（同轮两个工具调用）：逐条插 user 会让它们中间夹一条
    // user 消息 —— 服务端要求 assistant(tool_calls) 后每个 id 的 tool 消息依次紧跟，配对一断就是 400
    const history: StoredMessage[] = [
      { id: 'm1', role: 'user', content: '看两张图', createdAt: '2025-01-01T00:00:00.000Z' },
      {
        id: 'm2',
        role: 'assistant',
        content: '',
        createdAt: '2025-01-01T00:00:00.000Z',
        toolCalls: [
          { id: 'c1', name: 'view_image', arguments: '{}', state: 'success' },
          { id: 'c2', name: 'view_image', arguments: '{}', state: 'success' },
        ],
      },
      {
        id: 'm3',
        role: 'tool',
        content: '已读取图片 a.png',
        createdAt: '2025-01-01T00:00:00.000Z',
        toolCallId: 'c1',
        images: ['C:\\tmp\\a.png'],
      },
      {
        id: 'm4',
        role: 'tool',
        content: '已读取图片 b.png',
        createdAt: '2025-01-01T00:00:00.000Z',
        toolCallId: 'c2',
        images: ['C:\\tmp\\b.png'],
      },
    ]

    const rec = createRecorder()
    const provider = createFakeProvider([{ text: '看到了' }])
    await run({
      rec,
      provider,
      tools: new ToolRegistry(),
      history,
      resolveImages: (paths) => paths.map((path) => ({ ...IMAGE, name: path })),
    })

    const messages = provider.calls[0]?.messages ?? []
    expect(messages.map((message) => message.role)).toEqual([
      'system',
      'user',
      'assistant',
      'tool',
      'tool',
      'user',
      'user',
    ])
    // 两条 tool 结果之后才是那一条合并的图片消息（两张图在同一条里）
    expect(messages[5]?.images?.map((image) => image.name)).toEqual([
      'C:\\tmp\\a.png',
      'C:\\tmp\\b.png',
    ])
  })
})

/**
 * 续跑与暂停原因（docs/06 §4.1，v15；v34 去掉预算那一态）。
 *
 * 这一组钉的是"长任务停下来时有说法、能接着跑"：
 * - `resume.nextRound` 从游标继续，且**不重复落盘用户消息**（续跑最经典的 bug）；
 * - 轮次用尽 / 被中断分别给 `pendingReason = 'max-rounds' | 'aborted'`
 *   （v34 起轮次上限是内核的防失控墙，`'budget'` 那一态随 token 预算一起退役）；
 * - `onRoundComplete` 每轮被调用一次且带本轮工具，让调用方能在"决定继续之前"落游标。
 */
describe('runAgentLoop · 续跑与暂停原因（v15 / v34）', () => {
  /** 每轮都发起一次工具调用的桩：rd-1 → rd-2 → … → 最后一段纯文本 */
  function toolRounds(count: number) {
    return Array.from({ length: count }, (_, index) => ({
      toolCalls: [
        {
          id: `call-${index + 1}`,
          name: 'echo',
          arguments: JSON.stringify({ text: `r${index + 1}` }),
        },
      ],
      // 每轮 100 token：`usedTokens` 是累计量，用例据此核对上报的数
      usage: { promptTokens: 60, completionTokens: 40, totalTokens: 100 },
    }))
  }

  it('resume.nextRound：从游标轮次继续，且不重复落盘用户消息', async () => {
    const rec = createRecorder()
    const provider = createFakeProvider([{ text: '收尾' }])
    const events = await drain(
      runAgentLoop({
        provider,
        model: 'm',
        systemPrompt: 'sys',
        userInput: '原始提问',
        history: [{ id: 'msg-0', role: 'user', content: '原始提问', createdAt: 't' }],
        tools: registryWithEcho(),
        sessionId: 's1',
        resume: { nextRound: 3, stepsDone: 3 },
        appendUserMessage: false,
        append: rec.append,
        updateToolCall: rec.updateToolCall,
      }),
    )

    // 没落盘任何用户消息：续跑的那条提问在上一个 job 里已经写过了
    expect(rec.messages.filter((item) => item.role === 'user')).toHaveLength(0)
    // 轮次是**绝对**轮次（续跑不把它当成第 0 轮）
    const text = events.find((event) => event.type === 'text')
    expect(text).toMatchObject({ type: 'text', round: 3 })
    // 历史里那条用户消息仍作为上下文送出（不重复 push，也不丢）
    const sent = provider.calls[0]?.messages ?? []
    expect(sent.filter((item) => item.role === 'user')).toHaveLength(1)
    expect(events.at(-1)).toMatchObject({ type: 'done', round: 3 })
  })

  it('轮次用尽：done 带 pending + pendingReason=max-rounds，且已产出的输出不丢', async () => {
    const rec = createRecorder()
    const provider = createFakeProvider(toolRounds(2))
    const events = await drain(
      runAgentLoop({
        provider,
        model: 'm',
        systemPrompt: 'sys',
        userInput: '干活',
        history: [],
        tools: registryWithEcho(),
        sessionId: 's1',
        maxRounds: 2,
        append: rec.append,
        updateToolCall: rec.updateToolCall,
      }),
    )

    expect(events.at(-1)).toMatchObject({
      type: 'done',
      pending: true,
      pendingReason: 'max-rounds',
      round: 1,
    })
    // 两轮的工具结果都回了填（不是"到点直接掐断"）
    expect(rec.messages.filter((item) => item.role === 'tool')).toHaveLength(2)
  })

  it('中断：done 带 pendingReason=aborted', async () => {
    const rec = createRecorder()
    const controller = new AbortController()
    controller.abort()
    const provider = createFakeProvider([{ text: '不该发出去' }])
    const events = await drain(
      runAgentLoop({
        provider,
        model: 'm',
        systemPrompt: 'sys',
        userInput: '干活',
        history: [],
        tools: registryWithEcho(),
        sessionId: 's1',
        signal: controller.signal,
        append: rec.append,
        updateToolCall: rec.updateToolCall,
      }),
    )

    expect(events.at(-1)).toMatchObject({ type: 'done', pending: true, pendingReason: 'aborted' })
    expect(provider.calls).toHaveLength(0)
  })

  it('onRoundComplete 每轮调一次，带轮次、用量与本轮工具（调用方据此落游标）', async () => {
    const rec = createRecorder()
    const provider = createFakeProvider(toolRounds(2))
    const rounds: Array<{ round: number; tools: string[]; usedTokens: number }> = []
    await drain(
      runAgentLoop({
        provider,
        model: 'm',
        systemPrompt: 'sys',
        userInput: '干活',
        history: [],
        tools: registryWithEcho(),
        sessionId: 's1',
        maxRounds: 2,
        append: rec.append,
        updateToolCall: rec.updateToolCall,
        onRoundComplete: (info) => {
          rounds.push({
            round: info.round,
            tools: info.pendingCalls.map((call) => call.name),
            usedTokens: info.usedTokens,
          })
        },
      }),
    )

    expect(rounds.map((item) => item.round)).toEqual([0, 1])
    expect(rounds.every((item) => item.tools.includes('echo'))).toBe(true)
    // 游标数据在"决定继续之前"就已就绪（最后一轮同样回调过）
    expect(rounds[1]?.usedTokens).toBeGreaterThan(0)
  })

  it('工具面每轮现取（v39.1）：请求内注册的工具下一轮就进请求体', async () => {
    const rec = createRecorder()
    const tools = new ToolRegistry()
    tools.register({
      name: 'install',
      description: '注册一个后置工具',
      parameters: { type: 'object', properties: {} },
      execute: async () => {
        tools.register({
          name: 'late',
          description: '后置工具',
          parameters: { type: 'object', properties: {} },
          execute: async () => ({ content: 'late-ok', summary: 'late' }),
        })
        return { content: 'installed', summary: 'installed' }
      },
    })
    const provider = createFakeProvider([
      { toolCalls: [{ id: 'c1', name: 'install', arguments: '{}' }] },
      { toolCalls: [{ id: 'c2', name: 'late', arguments: '{}' }] },
      { text: '完成' },
    ])
    const roundTools: number[] = []
    await drain(
      runAgentLoop({
        provider,
        model: 'm',
        systemPrompt: 'sys',
        userInput: 'x',
        history: [],
        tools,
        sessionId: 's1',
        append: rec.append,
        updateToolCall: rec.updateToolCall,
        onRoundStart: () => roundTools.push(tools.toLlmTools().length),
      }),
    )

    // 首轮只有 install；第二轮起 late 进请求体（旧实现只在循环开始取一次，永远看不到它）
    expect(provider.calls[0]?.tools?.map((tool) => tool.name)).toEqual(['install'])
    expect(provider.calls[1]?.tools?.map((tool) => tool.name)).toEqual(['install', 'late'])
    expect(roundTools[0]).toBe(1)
    expect(roundTools[1]).toBe(2)
    // 后置工具确实执行并回填（不是只出现在清单里）
    expect(rec.messages.some((message) => message.content.includes('late-ok'))).toBe(true)
  })

  it('toolNameScope 定死线路名：请求内新增的工具不会与既有工具撞 wire 名', async () => {
    const rec = createRecorder()
    const tools = new ToolRegistry()
    tools.register({
      name: 'plugin.a.b',
      description: '点号工具',
      parameters: { type: 'object', properties: {} },
      execute: async () => ({ content: 'dot-ok', summary: 'dot' }),
    })
    tools.register({
      name: 'plugin_a_b',
      description: '下划线工具',
      parameters: { type: 'object', properties: {} },
      execute: async () => ({ content: 'under-ok', summary: 'under' }),
    })
    let revealed = false
    tools.register({
      name: 'reveal',
      description: '揭示点号工具',
      parameters: { type: 'object', properties: {} },
      execute: async () => {
        revealed = true
        return { content: 'revealed', summary: 'revealed' }
      },
    })
    const visible = (): string[] =>
      revealed ? ['plugin.a.b', 'plugin_a_b', 'reveal'] : ['plugin_a_b', 'reveal']
    /** 首轮看不见点号工具：模拟「请求内新增工具」 */
    const view: ToolSource = {
      get: (name) => (visible().includes(name) ? tools.get(name) : undefined),
      list: () => tools.list().filter((tool) => visible().includes(tool.name)),
      toLlmTools: () => tools.toLlmTools().filter((tool) => visible().includes(tool.name)),
    }
    const provider = createFakeProvider([
      { toolCalls: [{ id: 'c1', name: 'reveal', arguments: '{}' }] },
      // 模型照第二轮清单里的线路名调用：它必须解回点号工具
      { toolCalls: [{ id: 'c2', name: 'plugin_a_b', arguments: '{}' }] },
      { text: '完成' },
    ])
    await drain(
      runAgentLoop({
        provider,
        model: 'm',
        systemPrompt: 'sys',
        userInput: 'x',
        history: [],
        tools: view,
        toolNameScope: tools.toLlmTools(),
        sessionId: 's1',
        append: rec.append,
        updateToolCall: rec.updateToolCall,
      }),
    )

    // 首轮只有下划线工具；它的线路名由 scope 决定（点号工具排在前面，先占 plugin_a_b）
    expect(provider.calls[0]?.tools?.map((tool) => tool.name)).toEqual(['plugin_a_b_2', 'reveal'])
    const second = provider.calls[1]?.tools?.map((tool) => tool.name) ?? []
    expect(second).toEqual(['plugin_a_b', 'plugin_a_b_2', 'reveal'])
    expect(new Set(second).size).toBe(second.length)
    expect(rec.messages.some((message) => message.content.includes('dot-ok'))).toBe(true)
  })
})

describe('工具执行上限（docs/06 §5）', () => {
  function baseLoop(tools: ToolRegistry, rec: ReturnType<typeof createRecorder>) {
    return {
      model: 'm',
      systemPrompt: 'sys',
      userInput: 'x',
      history: [] as never[],
      tools,
      sessionId: 'quick',
      append: rec.append,
      updateToolCall: rec.updateToolCall,
    }
  }

  it('挂起到达上限：超时错误回填、卡片置 error、循环继续收敛（不是整条请求报错）', async () => {
    const rec = createRecorder()
    const tools = new ToolRegistry()
    let callSignal: AbortSignal | undefined
    let settledAfterAbort = false
    tools.register({
      name: 'hang',
      description: '永不返回',
      parameters: { type: 'object', properties: {} },
      execute: (_input, ctx) =>
        new Promise<ToolResult>((_resolve, reject) => {
          callSignal = ctx.signal
          ctx.signal?.addEventListener('abort', () => {
            // 超时之后这次调用仍在背后跑完并拒绝：循环必须吞掉它（不变成 unhandledRejection）
            settledAfterAbort = true
            reject(new Error('背后拒绝'))
          })
        }),
    })
    const provider = createFakeProvider([
      { toolCalls: [{ id: 'c1', name: 'hang', arguments: '{}' }] },
      { text: '已改道' },
    ])
    const events = await drain(
      runAgentLoop({ ...baseLoop(tools, rec), provider, toolTimeoutMs: 20 }),
    )

    const toolEvents = events.filter((event) => event.type === 'tool')
    expect(toolEvents.map((event) => event.call.state)).toEqual(['running', 'error'])
    expect(toolEvents[1]?.call.outputSummary).toContain('超时')
    // 真的中止了这一次调用（工具据此能收尾，不是让它背后空跑）
    expect(callSignal?.aborted).toBe(true)

    // 落盘仍是 user → assistant(toolCalls) → tool → assistant：超时不破坏配对链
    expect(rec.messages.map((item) => item.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'assistant',
    ])
    const toolMessage = rec.messages[2]
    expect(toolMessage?.content).toContain('不要原样重试')
    // 回填给模型后循环继续，第二轮正常收敛
    expect(events.at(-1)).toMatchObject({ type: 'done' })
    expect(events.some((event) => event.type === 'error')).toBe(false)
    await Promise.resolve()
    expect(settledAfterAbort).toBe(true)
  })

  it('工具声明 timeoutMs: 0 = 不限：请求级上限不砍它', async () => {
    const rec = createRecorder()
    const tools = new ToolRegistry()
    tools.register({
      name: 'slow',
      description: '比请求级上限慢，但不该被砍',
      parameters: { type: 'object', properties: {} },
      timeoutMs: 0,
      execute: async () => {
        await new Promise((resolve) => setTimeout(resolve, 60))
        return { content: '慢但正常' }
      },
    })
    const provider = createFakeProvider([
      { toolCalls: [{ id: 'c1', name: 'slow', arguments: '{}' }] },
      { text: '好' },
    ])
    const events = await drain(
      runAgentLoop({ ...baseLoop(tools, rec), provider, toolTimeoutMs: 5 }),
    )

    const toolEvents = events.filter((event) => event.type === 'tool')
    expect(toolEvents.map((event) => event.call.state)).toEqual(['running', 'success'])
    expect(events.at(-1)).toMatchObject({ type: 'done' })
  })

  it('外层取消照常传到本次调用：per-call controller 不吞掉用户的停止', async () => {
    const rec = createRecorder()
    const tools = new ToolRegistry()
    let callSignal: AbortSignal | undefined
    tools.register({
      name: 'hang',
      description: '永不返回',
      parameters: { type: 'object', properties: {} },
      // 上限给足：这一次中止必须来自外层取消，而不是超时
      timeoutMs: 60_000,
      execute: (_input, ctx) =>
        new Promise<ToolResult>((_resolve, reject) => {
          callSignal = ctx.signal
          ctx.signal?.addEventListener('abort', () => reject(new Error('已取消')))
        }),
    })
    const controller = new AbortController()
    const provider = createFakeProvider([
      { toolCalls: [{ id: 'c1', name: 'hang', arguments: '{}' }] },
      { text: '不该到这里' },
    ])
    const timer = setTimeout(() => controller.abort(), 20)
    const events = await drain(
      runAgentLoop({
        ...baseLoop(tools, rec),
        provider,
        signal: controller.signal,
        toolTimeoutMs: 5,
      }),
    )
    clearTimeout(timer)

    expect(callSignal?.aborted).toBe(true)
    // 按「暂停」收尾（与既有的取消口径一致）
    expect(events.at(-1)).toMatchObject({ type: 'done', pending: true, pendingReason: 'aborted' })
  })
})

describe('运行中插话的注入点（docs/06 §5.3）', () => {
  function echoRegistry(): ToolRegistry {
    const tools = new ToolRegistry()
    tools.register({
      name: 'echo',
      description: '回显',
      parameters: { type: 'object', properties: {} },
      execute: async () => ({ content: 'done', summary: 'done' }),
    })
    return tools
  }

  it('注入排在游标回调之后：这一轮的进度不会因为插话而丢', async () => {
    const rec = createRecorder()
    const provider = createFakeProvider([
      { toolCalls: [{ id: 'c1', name: 'echo', arguments: '{}' }] },
      { text: '收到' },
    ])
    const order: string[] = []
    let pending: string | undefined = '插话的一句'
    await drain(
      runAgentLoop({
        provider,
        model: 'm',
        systemPrompt: 'sys',
        userInput: 'x',
        history: [],
        tools: echoRegistry(),
        sessionId: 'quick',
        append: (message) => {
          order.push(`append:${message.role}`)
          return rec.append(message)
        },
        updateToolCall: rec.updateToolCall,
        onRoundComplete: () => {
          order.push('cursor')
        },
        takePendingInput: () => {
          order.push('take')
          const text = pending
          pending = undefined
          return text === undefined ? undefined : { text }
        },
      }),
    )

    // take（取话）→ append（落那条用户消息）→ 都排在 cursor 之后：
    // 游标先落盘，崩溃续跑时这条插话已经在会话历史里，既不会丢也不会重。
    // 两次 take 是同一条边界的**排空**语义：第二次取到 undefined 才知道队列真的空了
    expect(order).toEqual([
      'append:user',
      'append:assistant',
      'append:tool',
      'cursor',
      'take',
      'append:user',
      'take',
      'append:assistant',
    ])
    // 下一轮请求真的带上了这句话
    expect(
      provider.calls[1]?.messages.some((m) => m.role === 'user' && m.content === '插话的一句'),
    ).toBe(true)
  })

  it('这就是最后一轮时不消费队列：留给调用方收尾后另起一次请求', async () => {
    const rec = createRecorder()
    const provider = createFakeProvider([
      { toolCalls: [{ id: 'c1', name: 'echo', arguments: '{}' }] },
      { text: '永远等不到' },
    ])
    let taken = 0
    const events = await drain(
      runAgentLoop({
        provider,
        model: 'm',
        systemPrompt: 'sys',
        userInput: 'x',
        history: [],
        tools: echoRegistry(),
        sessionId: 'quick',
        maxRounds: 1,
        append: rec.append,
        updateToolCall: rec.updateToolCall,
        takePendingInput: () => {
          taken += 1
          return { text: '排队的一句' }
        },
      }),
    )

    // 消费掉却发不出去 = 这句话凭空消失；所以最后一轮**不问**队列
    expect(taken).toBe(0)
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      pending: true,
      pendingReason: 'max-rounds',
    })
    expect(rec.messages.some((message) => message.content === '排队的一句')).toBe(false)
  })

  it('插话的附件走一次性 system 片段，不进会话历史', async () => {
    const rec = createRecorder()
    const provider = createFakeProvider([
      { toolCalls: [{ id: 'c1', name: 'echo', arguments: '{}' }] },
      { text: '读到了' },
    ])
    let pending: { text: string; extraContext: string } | undefined = {
      text: '看这个文件',
      extraContext: '【附件正文】第一行',
    }
    await drain(
      runAgentLoop({
        provider,
        model: 'm',
        systemPrompt: 'sys',
        userInput: 'x',
        history: [],
        tools: echoRegistry(),
        sessionId: 'quick',
        append: rec.append,
        updateToolCall: rec.updateToolCall,
        takePendingInput: () => {
          const next = pending
          pending = undefined
          return next
        },
      }),
    )

    expect(
      provider.calls[1]?.messages.some(
        (m) => m.role === 'system' && m.content === '【附件正文】第一行',
      ),
    ).toBe(true)
    // 落盘的只有那句话本身：附件正文是本轮性上下文，与首次发送同一口径
    expect(rec.messages.filter((m) => m.role === 'user').map((m) => m.content)).toEqual([
      'x',
      '看这个文件',
    ])
  })
})

describe('同轮工具并发（docs/06 §5）', () => {
  /**
   * 记录「同时在跑几条」的工具工厂。
   *
   * `maxActive` 是这类用例唯一的硬证据：断言"看起来快了一点"会随机器负载抖，
   * 而并发计数为 2 只有真的同时在跑才可能出现。
   */
  function createTracker() {
    let active = 0
    let maxActive = 0
    const order: string[] = []
    return {
      get maxActive(): number {
        return maxActive
      },
      order,
      tool(
        name: string,
        options: { parallel?: boolean; sensitivity?: 'safe' | 'confirm'; ms?: number } = {},
      ) {
        return {
          name,
          description: name,
          parameters: { type: 'object' as const, properties: {} },
          ...(options.parallel === undefined ? {} : { parallel: options.parallel }),
          ...(options.sensitivity === undefined ? {} : { sensitivity: options.sensitivity }),
          execute: async (): Promise<ToolResult> => {
            active += 1
            maxActive = Math.max(maxActive, active)
            order.push(`start:${name}`)
            await new Promise((resolve) => setTimeout(resolve, options.ms ?? 10))
            order.push(`end:${name}`)
            active -= 1
            return { content: name }
          },
        }
      },
    }
  }

  function registryOf(tools: ToolRegistry, list: Parameters<ToolRegistry['register']>[0][]) {
    for (const item of list) tools.register(item)
    return tools
  }

  async function runWith(tools: ToolRegistry, calls: Array<{ id: string; name: string }>) {
    const rec = createRecorder()
    const provider = createFakeProvider([
      { toolCalls: calls.map((call) => ({ ...call, arguments: '{}' })) },
      { text: '收工' },
    ])
    const events = await drain(
      runAgentLoop({
        provider,
        model: 'm',
        systemPrompt: 'sys',
        userInput: 'x',
        history: [],
        tools,
        sessionId: 'quick',
        append: rec.append,
        updateToolCall: rec.updateToolCall,
      }),
    )
    return { rec, events, provider }
  }

  it('相邻的只读并发批：两条真的同时在跑', async () => {
    const tracker = createTracker()
    const tools = registryOf(new ToolRegistry(), [
      tracker.tool('a', { parallel: true }),
      tracker.tool('b', { parallel: true }),
    ])
    const { events, rec } = await runWith(tools, [
      { id: 'a', name: 'a' },
      { id: 'b', name: 'b' },
    ])

    expect(tracker.maxActive).toBe(2)
    // 起跑事件成对先发，结果事件按原始下标落地 —— 卡片状态序列仍然确定
    const toolEvents = events.filter((event) => event.type === 'tool')
    expect(toolEvents.map((event) => event.call.id)).toEqual(['a', 'b', 'a', 'b'])
    expect(toolEvents.map((event) => event.call.state)).toEqual([
      'running',
      'running',
      'success',
      'success',
    ])
    // 落盘顺序仍是「assistant(toolCalls) → a 的结果 → b 的结果」：配对链没被并发打断
    const toolMessages = rec.messages.filter((item) => item.role === 'tool')
    expect(toolMessages.map((item) => item.toolCallId)).toEqual(['a', 'b'])
  })

  it('并发度上限：超出的排队等位，不丢弃也不改序（agent.loop.maxParallelCalls）', async () => {
    const tracker = createTracker()
    const tools = registryOf(new ToolRegistry(), [
      tracker.tool('a', { parallel: true }),
      tracker.tool('b', { parallel: true }),
      tracker.tool('c', { parallel: true }),
      tracker.tool('d', { parallel: true }),
    ])
    const rec = createRecorder()
    const provider = createFakeProvider([
      {
        toolCalls: [
          { id: 'a', name: 'a', arguments: '{}' },
          { id: 'b', name: 'b', arguments: '{}' },
          { id: 'c', name: 'c', arguments: '{}' },
          { id: 'd', name: 'd', arguments: '{}' },
        ],
      },
      { text: '好' },
    ])
    await drain(
      runAgentLoop({
        provider,
        model: 'm',
        systemPrompt: 'sys',
        userInput: 'x',
        history: [],
        tools,
        sessionId: 'quick',
        maxParallelCalls: 2,
        append: rec.append,
        updateToolCall: rec.updateToolCall,
      }),
    )

    // 闸门真的生效：同一时刻最多 2 条在跑
    expect(tracker.maxActive).toBe(2)
    // 四条都被执行，且顺序仍是模型写下的那一条（排队 ≠ 丢弃 / 重排）
    expect(tracker.order).toEqual([
      'start:a',
      'start:b',
      'end:a',
      'start:c',
      'end:b',
      'start:d',
      'end:c',
      'end:d',
    ])
    expect(
      rec.messages.filter((item) => item.role === 'tool').map((item) => item.toolCallId),
    ).toEqual(['a', 'b', 'c', 'd'])
  })

  it('非并发调用是串行屏障：它后面的只读调用不越过它提前起跑', async () => {
    const tracker = createTracker()
    const tools = registryOf(new ToolRegistry(), [
      tracker.tool('a', { parallel: true }),
      tracker.tool('b'), // 未声明 parallel → 屏障
      tracker.tool('c', { parallel: true }),
    ])
    await runWith(tools, [
      { id: 'a', name: 'a' },
      { id: 'b', name: 'b' },
      { id: 'c', name: 'c' },
    ])

    expect(tracker.maxActive).toBe(1)
    expect(tracker.order).toEqual(['start:a', 'end:a', 'start:b', 'end:b', 'start:c', 'end:c'])
  })

  it('confirm 级即使声明 parallel 也绝不并发', async () => {
    const tracker = createTracker()
    const tools = registryOf(new ToolRegistry(), [
      tracker.tool('a', { parallel: true, sensitivity: 'confirm' }),
      tracker.tool('b', { parallel: true, sensitivity: 'confirm' }),
    ])
    const rec = createRecorder()
    const provider = createFakeProvider([
      {
        toolCalls: [
          { id: 'a', name: 'a', arguments: '{}' },
          { id: 'b', name: 'b', arguments: '{}' },
        ],
      },
      { text: '好' },
    ])
    await drain(
      runAgentLoop({
        provider,
        model: 'm',
        systemPrompt: 'sys',
        userInput: 'x',
        history: [],
        tools,
        sessionId: 'quick',
        append: rec.append,
        updateToolCall: rec.updateToolCall,
        // 两道确认都放行：并发与否只该由执行计划决定，不该由"卡片还没点"卡住
        confirmTool: () => Promise.resolve(true as const),
      }),
    )

    // 一次弹两张确认卡片是不可接受的：批准动作必须逐次发生
    expect(tracker.maxActive).toBe(1)
  })

  it('planParallelGroups：连续可并发并批，串行与未知工具各自成批', () => {
    const tools = new ToolRegistry()
    tools.register({
      name: 'p1',
      description: 'p',
      parameters: { type: 'object', properties: {} },
      sensitivity: 'safe',
      parallel: true,
      execute: async () => ({ content: 'p1' }),
    })
    tools.register({
      name: 'p2',
      description: 'p',
      parameters: { type: 'object', properties: {} },
      sensitivity: 'safe',
      parallel: true,
      execute: async () => ({ content: 'p2' }),
    })
    tools.register({
      name: 'serial',
      description: 's',
      parameters: { type: 'object', properties: {} },
      sensitivity: 'safe',
      execute: async () => ({ content: 'serial' }),
    })
    const call = (name: string, index: number): StoredToolCall => ({
      id: `c${index}`,
      name,
      arguments: '{}',
      state: 'running',
    })

    const grouped = (names: string[]): string[][] =>
      planParallelGroups(
        tools,
        names.map((name, index) => call(name, index)),
      ).map((group) => group.map((item) => item.name))

    expect(grouped(['p1', 'p2', 'p1'])).toEqual([['p1', 'p2', 'p1']])
    expect(grouped(['p1', 'serial', 'p1', 'p1'])).toEqual([['p1'], ['serial'], ['p1', 'p1']])
    // 未注册的工具按串行走：让它去拿「工具不存在」的确定性错误，而不是混进并发批
    expect(grouped(['p1', 'nope', 'p1'])).toEqual([['p1'], ['nope'], ['p1']])
    expect(grouped([])).toEqual([])
  })

  it('两路并行子代理的进度事件都带自己的 callId（任务卡各自归位）', async () => {
    const makeProgressTool = (name: string) => ({
      name,
      description: name,
      parameters: { type: 'object' as const, properties: {} },
      sensitivity: 'safe' as const,
      parallel: true,
      execute: async (_input: unknown, ctx: ToolContext) => {
        const snapshot = (status: 'running' | 'success') => ({
          taskId: `task-${name}`,
          callId: ctx.toolCallId ?? '',
          description: name,
          prompt: name,
          status,
          startedAt: Date.now(),
          steps: [],
          toolCalls: 0,
        })
        ctx.emitProgress?.({ kind: 'subagent', snapshot: snapshot('running') })
        await new Promise((resolve) => setTimeout(resolve, 5))
        ctx.emitProgress?.({ kind: 'subagent', snapshot: snapshot('success') })
        return { content: name, summary: name }
      },
    })
    const tools = registryOf(new ToolRegistry(), [
      makeProgressTool('sub-a'),
      makeProgressTool('sub-b'),
    ])
    const { events } = await runWith(tools, [
      { id: 'c-a', name: 'sub-a' },
      { id: 'c-b', name: 'sub-b' },
    ])

    const progress = events.filter(
      (event): event is Extract<AgentLoopEvent, { type: 'subagent' }> => event.type === 'subagent',
    )
    expect(new Set(progress.map((event) => event.callId))).toEqual(new Set(['c-a', 'c-b']))
    // 每路都至少到达终态；快照是“当前态”，中间态可能被合并
    expect(
      progress.some(
        (event) => event.snapshot.taskId === 'task-sub-a' && event.snapshot.status === 'success',
      ),
    ).toBe(true)
    expect(
      progress.some(
        (event) => event.snapshot.taskId === 'task-sub-b' && event.snapshot.status === 'success',
      ),
    ).toBe(true)
  })
})

describe('buildNextHints（Computer Use 下一步兜底）', () => {
  function hintRegistry(captured: ToolContext[]): ToolRegistry {
    const tools = new ToolRegistry()
    const register = (name: string, label: string | undefined): void => {
      tools.register({
        name,
        description: name,
        parameters: { type: 'object', properties: {} },
        ...(label === undefined ? {} : { nextStepLabel: () => label }),
        execute: async (_input, ctx) => {
          captured.push(ctx)
          return { content: name, summary: name }
        },
      })
    }
    register('first', '点击屏幕')
    register('second', '输入文字')
    return tools
  }

  function call(id: string, name: string, args = '{}'): StoredToolCall {
    return { id, name, arguments: args, state: 'running' }
  }

  it('为每条调用取紧邻下一条的 nextStepLabel；最后一条没有', () => {
    const hints = buildNextHints(
      [call('c1', 'first', '{"x":1}'), call('c2', 'second', '{"text":"a"}')],
      hintRegistry([]),
    )
    expect(hints.get('c1')).toBe('输入文字')
    expect(hints.has('c2')).toBe(false)
  })

  it('下一条工具没有 label / 参数不是合法 JSON 时跳过（不阻塞执行）', () => {
    const withoutLabel = new ToolRegistry()
    withoutLabel.register({
      name: 'plain',
      description: 'plain',
      parameters: { type: 'object', properties: {} },
      execute: async () => ({ content: 'plain' }),
    })
    withoutLabel.register({
      name: 'second',
      description: 'second',
      parameters: { type: 'object', properties: {} },
      nextStepLabel: () => '输入文字',
      execute: async () => ({ content: 'second' }),
    })
    expect(
      buildNextHints([call('c1', 'second'), call('c2', 'plain')], withoutLabel).has('c1'),
    ).toBe(false)
    expect(
      buildNextHints(
        [call('c1', 'second'), call('c2', 'second', '{bad json')],
        hintRegistry([]),
      ).has('c1'),
    ).toBe(false)
  })

  it('循环把下一条调用的 label 放进上一条的 ToolContext，最后一条没有', async () => {
    const contexts: ToolContext[] = []
    const tools = hintRegistry(contexts)
    const rec = createRecorder()
    const provider = createFakeProvider([
      {
        toolCalls: [
          { id: 'c1', name: 'first', arguments: '{}' },
          { id: 'c2', name: 'second', arguments: '{}' },
        ],
      },
      { text: '收尾' },
    ])
    await drain(
      runAgentLoop({
        provider,
        model: 'm',
        systemPrompt: 'sys',
        userInput: 'x',
        history: [],
        tools,
        sessionId: 's',
        append: rec.append,
        updateToolCall: rec.updateToolCall,
      }),
    )
    expect(contexts).toHaveLength(2)
    expect(contexts[0]?.nextStepHint).toBe('输入文字')
    expect(contexts[1]?.nextStepHint).toBeUndefined()
  })

  it('执行级工具守卫：拒绝的工具不进入确认也不执行，允许的工具恰好执行一次', async () => {
    const executed: string[] = []
    const confirmed: string[] = []
    const tools = new ToolRegistry()
    tools.register({
      name: 'read_file',
      description: 'read',
      parameters: { type: 'object' },
      sensitivity: 'safe',
      execute: async () => {
        executed.push('read_file')
        return { content: 'ok' }
      },
    })
    tools.register({
      name: 'run_command',
      description: 'cmd',
      parameters: { type: 'object' },
      sensitivity: 'confirm',
      execute: async () => {
        executed.push('run_command')
        return { content: 'ok' }
      },
    })
    const rec = createRecorder()
    const provider = createFakeProvider([
      {
        toolCalls: [
          { id: 'c1', name: 'read_file', arguments: '{}' },
          { id: 'c2', name: 'run_command', arguments: '{}' },
        ],
      },
      { text: '收尾' },
    ])
    const events = await drain(
      runAgentLoop({
        provider,
        model: 'm',
        systemPrompt: 'sys',
        userInput: 'x',
        history: [],
        tools,
        sessionId: 's',
        append: rec.append,
        updateToolCall: rec.updateToolCall,
        confirmTool: async (info) => {
          confirmed.push(info.name)
          return true
        },
        toolGuard: (name) => (name === 'run_command' ? 'isolation-unavailable' : undefined),
      }),
    )
    expect(executed).toEqual(['read_file'])
    expect(confirmed).toEqual([])
    expect(
      events.filter((event) => event.type === 'tool').map((event) => event.call.state),
    ).toEqual(['running', 'success', 'running', 'error'])
  })
})
