import { describe, expect, it } from 'vitest'
import { createMemoryLogger } from '@aurora/shared'
import {
  SESSION_SUMMARY_INDEX_FILE,
  SessionStore,
  legacySessionFilePath,
  normalizeSessionId,
  sessionFilePath,
} from './store.js'
import { join } from 'node:path'
import { SESSION_DIR, TestFileSystem } from '../testing/fileSystem.js'
import type { StoredMessage } from './types.js'

function setup(seed: Record<string, string> = {}) {
  const fs = new TestFileSystem(seed)
  const logger = createMemoryLogger()
  const store = new SessionStore({
    dir: SESSION_DIR,
    fs,
    logger,
    writeDebounceMs: 0,
    maxMessages: 5,
  })
  return { store, fs, logger }
}

function message(role: StoredMessage['role'], content: string): StoredMessage {
  return { id: `m-${content}`, role, content, createdAt: '2025-01-01T00:00:00.000Z' }
}

describe('normalizeSessionId', () => {
  it('归一非法字符与空值（防路径穿越）', () => {
    expect(normalizeSessionId('quick')).toBe('quick')
    expect(normalizeSessionId('../../evil')).toBe('______evil')
    expect(normalizeSessionId('a/b\\c')).toBe('a_b_c')
    expect(normalizeSessionId('   ')).toBe('settings')
    expect(normalizeSessionId('')).toBe('settings')
  })

  it('会话文件路径使用归一后的 id', () => {
    expect(sessionFilePath(SESSION_DIR, '../x')).toBe(`${SESSION_DIR}\\___x.jsonl`)
    expect(sessionFilePath(SESSION_DIR, 'quick')).toBe(`${SESSION_DIR}\\quick.jsonl`)
    expect(legacySessionFilePath(SESSION_DIR, '../x')).toBe(`${SESSION_DIR}\\___x.json`)
  })
})

describe('SessionStore', () => {
  it('追加消息并原子落盘（含工具消息）', async () => {
    const { store, fs } = setup()
    await store.append('quick', { role: 'user', content: '你好', requestId: 'req-1' })
    await store.append('quick', {
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'c1', name: 'use_skill', arguments: '{}', state: 'running' }],
    })
    await store.append('quick', { role: 'tool', content: '技能正文', toolCallId: 'c1' })
    await store.flush()

    const path = sessionFilePath(SESSION_DIR, 'quick')
    expect(fs.writeLog).toContain(path)
    const persisted = readFile(fs, 'quick') as unknown as {
      version: number
      sessionId: string
      messages: StoredMessage[]
    }
    expect(persisted.version).toBe(8)
    expect(persisted.sessionId).toBe('quick')
    expect(persisted.messages).toHaveLength(3)
    expect(persisted.messages[0]?.requestId).toBe('req-1')
    expect(persisted.messages[2]?.toolCallId).toBe('c1')
    // 没有 meta 的会话不该凭空多出一个 `"meta": {}`（老文件形状保持不变）
    expect(isEmptyRecord(persisted.meta)).toBe(true)
  })

  it('append 尊重传入的 id，且与 nextMessageId 预领的 id 一致（正文流式的前提）', async () => {
    const { store } = setup()
    // 流式渲染要求「边收边发」的 id 与落盘 id 相同：循环先领、append 原样用
    const preallocated = store.nextMessageId()
    const stored = await store.append('quick', {
      id: preallocated,
      role: 'assistant',
      content: '边流边渲染',
    })
    expect(stored.id).toBe(preallocated)
    const messages = await store.get('quick')
    expect(messages.map((item) => item.id)).toEqual([preallocated])
    // 未给 id 时仍然自动生成（旧调用点不受影响）
    const generated = await store.append('quick', { role: 'user', content: '你好' })
    expect(generated.id).toMatch(/^msg-\d+-\d+$/)
    expect(generated.id).not.toBe(preallocated)
  })

  it('usageTotals 按会话前缀汇总真实 meta.usage，不混入普通会话', async () => {
    const { store, fs } = setup()
    await store.addUsage('awareness-a', {
      promptTokens: 100,
      completionTokens: 20,
      totalTokens: 120,
      cachedTokens: 40,
    })
    await store.addUsage('awareness-b', {
      promptTokens: 50,
      completionTokens: 10,
      totalTokens: 60,
      cachedTokens: 0,
    })
    await store.addUsage('chat-c', {
      promptTokens: 999,
      completionTokens: 1,
      totalTokens: 1_000,
    })
    await store.flush()
    expect(await store.usageTotals('awareness-')).toEqual({
      promptTokens: 150,
      completionTokens: 30,
      totalTokens: 180,
      cachedTokens: 40,
      rounds: 2,
    })
    expect(await store.usageTotals('missing-')).toBeUndefined()

    const reloaded = new SessionStore({
      dir: SESSION_DIR,
      fs,
      logger: createMemoryLogger(),
      writeDebounceMs: 0,
    })
    expect(await reloaded.usageTotals('awareness-')).toEqual({
      promptTokens: 150,
      completionTokens: 30,
      totalTokens: 180,
      cachedTokens: 40,
      rounds: 2,
    })
  })

  it('估算用量单独累计，不污染计费用量与缓存命中率', async () => {
    const { store, fs } = setup()
    await store.addUsage('main', {
      promptTokens: 100,
      completionTokens: 20,
      totalTokens: 120,
      cachedTokens: 40,
    })
    await store.addUsage('main', {
      promptTokens: 9,
      completionTokens: 7,
      totalTokens: 16,
      estimated: true,
    })
    await store.flush()
    const reloaded = new SessionStore({
      dir: SESSION_DIR,
      fs,
      logger: createMemoryLogger(),
      writeDebounceMs: 0,
    })
    expect(await reloaded.usageTotals('main')).toEqual({
      promptTokens: 100,
      completionTokens: 20,
      totalTokens: 120,
      cachedTokens: 40,
      rounds: 1,
    })
    const raw = readFile(fs, 'main') as unknown as {
      meta?: { usage?: Record<string, number> }
    }
    expect(raw.meta?.usage).toMatchObject({
      rounds: 1,
      estimatedRounds: 1,
      estimatedPromptTokens: 9,
      estimatedCompletionTokens: 7,
      estimatedTotalTokens: 16,
    })
  })

  it('nextMessageId 不落盘、不与自动生成的 id 相撞', async () => {
    const { store, fs } = setup()
    const a = store.nextMessageId()
    const b = store.nextMessageId()
    expect(a).not.toBe(b)
    // 预领一个 id 不该在磁盘上留下任何消息
    expect(await store.get('quick')).toEqual([])
    expect((await fs.readdir(SESSION_DIR)).length).toBe(0)
    const appended = await store.append('quick', { role: 'user', content: 'x' })
    expect([a, b]).not.toContain(appended.id)
  })

  it('懒加载：第二次读取不再读盘', async () => {
    const { store, fs } = setup()
    await store.append('quick', { role: 'user', content: 'a' })
    await store.flush()
    const before = fs.writeLog.length
    const again = await store.get('quick')
    expect(again).toHaveLength(1)
    expect(fs.writeLog.length).toBe(before)
  })

  it('从磁盘恢复已有会话', async () => {
    const path = legacySessionFilePath(SESSION_DIR, 'main')
    const { store } = setup({
      [path]: JSON.stringify({
        version: 1,
        sessionId: 'main',
        updatedAt: '2025-01-01T00:00:00.000Z',
        messages: [message('user', '历史提问'), message('assistant', '历史回答')],
      }),
    })
    const messages = await store.get('main')
    expect(messages.map((item) => item.content)).toEqual(['历史提问', '历史回答'])
  })

  it('损坏文件：备份后重建为空会话（不丢证据）', async () => {
    const path = legacySessionFilePath(SESSION_DIR, 'main')
    const { store, fs, logger } = setup({ [path]: '{ not json' })
    const messages = await store.get('main')
    expect(messages).toEqual([])
    const backups = [...fs.files.keys()].filter((item) => item.includes('.corrupt-'))
    expect(backups).toHaveLength(1)
    expect(logger.entries.some((line) => line.includes('会话文件解析失败'))).toBe(true)
  })

  it('结构非法的消息被过滤，单个坏消息不影响整份会话', async () => {
    const path = legacySessionFilePath(SESSION_DIR, 'main')
    const { store } = setup({
      [path]: JSON.stringify({
        version: 1,
        sessionId: 'main',
        updatedAt: '2025-01-01T00:00:00.000Z',
        messages: [message('user', 'ok'), { id: 42, role: 'nope' }],
      }),
    })
    const messages = await store.get('main')
    expect(messages).toHaveLength(1)
  })

  it('超出条数上限时裁剪最旧消息（保留新消息）', async () => {
    const { store } = setup()
    for (let index = 0; index < 8; index += 1) {
      await store.append('quick', { role: 'user', content: `m${index}` })
    }
    const messages = await store.get('quick')
    expect(messages).toHaveLength(5)
    expect(messages[0]?.content).toBe('m3')
    expect(messages[4]?.content).toBe('m7')
  })

  it('updateToolCall 原地更新工具状态', async () => {
    const { store } = setup()
    const assistant = await store.append('quick', {
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'c1', name: 'use_skill', arguments: '{}', state: 'running' }],
    })
    await store.updateToolCall(assistant.id, {
      id: 'c1',
      name: 'use_skill',
      arguments: '{}',
      state: 'success',
      outputSummary: '已加载',
    })
    const messages = await store.get('quick')
    expect(messages).toHaveLength(1)
    expect(messages[0]?.toolCalls?.[0]?.state).toBe('success')
    expect(messages[0]?.toolCalls?.[0]?.outputSummary).toBe('已加载')
  })

  it('rendererHistory 把工具卡片转成渲染层形状（arguments → input，子代理快照透传）', async () => {
    const { store, fs, logger } = setup()
    await store.append('quick', {
      role: 'assistant',
      content: 'a1',
      requestId: 'req-history',
      toolCalls: [
        {
          id: 'c1',
          name: 'task',
          arguments: '{"description":"查资料","prompt":"..."}',
          state: 'success',
          outputSummary: '子代理：查资料',
          subagent: {
            taskId: 't1',
            callId: 'c1',
            description: '查资料',
            prompt: '...',
            status: 'success',
            startedAt: 1,
            endedAt: 2,
            steps: [],
            toolCalls: 1,
            report: '报告',
          },
        },
        // 夹具 / 早期数据可能已经是渲染层形状（只有 input、没有 arguments）：
        // 曾经在这里直接读 `arguments.trim()`，抛错会让整份历史读不出来（界面全空）
        { id: 'c2', name: 'read_file', input: { path: 'a.txt' }, state: 'success' } as never,
      ],
    })

    await store.flush()
    const reopened = new SessionStore({ dir: SESSION_DIR, fs, logger })
    const history = await reopened.rendererHistory('quick')
    expect(history[0]?.requestId).toBe('req-history')
    const calls = history[0]?.toolCalls ?? []
    expect(calls[0]).toMatchObject({
      id: 'c1',
      name: 'task',
      state: 'success',
      input: { description: '查资料', prompt: '...' },
      outputSummary: '子代理：查资料',
    })
    expect(calls[0]?.subagent?.report).toBe('报告')
    expect(calls[1]?.input).toEqual({ path: 'a.txt' })
  })

  it('rendererHistory 过滤工具与 system 消息，limit 取最近 N 条', async () => {
    const { store } = setup()
    await store.append('quick', { role: 'user', content: 'q1' })
    await store.append('quick', { role: 'assistant', content: 'a1' })
    await store.append('quick', { role: 'tool', content: 'tool-out', toolCallId: 'c1' })
    await store.append('quick', { role: 'system', content: 'sys' })
    await store.append('quick', { role: 'user', content: 'q2' })

    const all = await store.rendererHistory('quick')
    expect(all.map((item) => item.content)).toEqual(['q1', 'a1', 'q2'])
    const limited = await store.rendererHistory('quick', 2)
    expect(limited.map((item) => item.content)).toEqual(['a1', 'q2'])
  })

  it('对话展示图片随工具卡持久化：历史只投影无路径元数据，displayImageOf 保留内部路径', async () => {
    const { store, fs } = setup()
    await store.append('quick', {
      role: 'assistant',
      content: '',
      toolCalls: [
        {
          id: 'c-img',
          name: 'show_image',
          arguments: '{"path":"result.png"}',
          state: 'success',
          displayImages: [
            {
              id: 'img-1',
              path: 'C:\\work\\result.png',
              name: 'result.png',
              mime: 'image/png',
              caption: '最终结果',
            },
          ],
        },
      ],
    })
    await store.flush()

    const history = await store.rendererHistory('quick')
    expect(history[0]?.toolCalls?.[0]?.displayImages).toEqual([
      { id: 'img-1', name: 'result.png', mime: 'image/png', caption: '最终结果' },
    ])
    expect(history[0]?.toolCalls?.[0]?.input).toEqual({ name: 'result.png' })
    expect(JSON.stringify(history)).not.toContain('C:\\\\work')
    expect(await store.displayImageOf('quick', 'img-1')).toEqual({
      id: 'img-1',
      path: 'C:\\work\\result.png',
      name: 'result.png',
      mime: 'image/png',
      caption: '最终结果',
    })

    const persisted = readFile(fs, 'quick') as unknown as {
      version: number
    }
    expect(persisted.version).toBe(8)
  })

  it('listSessions 合并内存与磁盘会话', async () => {
    const path = legacySessionFilePath(SESSION_DIR, 'main')
    const { store } = setup({
      [path]: JSON.stringify({ version: 1, sessionId: 'main', messages: [] }),
    })
    await store.append('quick', { role: 'user', content: 'a' })
    expect(await store.listSessions()).toEqual(['main', 'quick'])
  })

  it('写盘失败保持脏标记并在 flush 时重试', async () => {
    const { store, fs, logger } = setup()
    fs.failNextWrite = true
    await store.append('quick', { role: 'user', content: 'a' })
    // 等首次写入的失败落地（防抖为 0，append 内已入队）
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(fs.files.has(sessionFilePath(SESSION_DIR, 'quick'))).toBe(false)
    expect(logger.entries.some((line) => line.includes('会话写入失败'))).toBe(true)

    // flush 会重试仍然脏的会话
    await store.flush()
    expect(fs.files.has(sessionFilePath(SESSION_DIR, 'quick'))).toBe(true)
  })

  it('clear 清空会话', async () => {
    const { store } = setup()
    await store.append('quick', { role: 'user', content: 'a' })
    await store.clear('quick')
    expect(await store.get('quick')).toEqual([])
  })
})

describe('SessionStore · 会话列表与新建（chat:sessions / chat:newSession）', () => {
  it('summaries 用首条用户消息作标题，并给出条数与更新时间', async () => {
    const { store } = setup()
    await store.append('main', { role: 'system', content: '系统提示词不参与渲染' })
    await store.append('main', { role: 'user', content: '帮我把数学作业分类' })
    await store.append('main', { role: 'assistant', content: '好的' })

    const summaries = await store.summaries()
    const main = summaries.find((item) => item.id === 'main')
    expect(main?.title).toBe('帮我把数学作业分类')
    // 只统计渲染层可见的用户 / 助手消息
    expect(main?.messageCount).toBe(2)
    expect(main?.updatedAt).not.toBe('')
  })

  it('标题过长时截断并加省略号', async () => {
    const { store } = setup()
    await store.append('main', { role: 'user', content: '一二三四五六七八九十'.repeat(5) })
    const summaries = await store.summaries()
    const title = summaries.find((item) => item.id === 'main')?.title ?? ''
    expect(title.endsWith('…')).toBe(true)
    expect(title.length).toBeLessThanOrEqual(25)
  })

  it('meta.title 优先于首条消息回退，并随会话落盘 / 重读', async () => {
    const { store, fs } = setup()
    await store.append('main', { role: 'user', content: '原始需求很长很长' })
    await expect(store.setTitle('main', '整理数学作业')).resolves.toBe(true)
    expect((await store.summaries()).find((item) => item.id === 'main')?.title).toBe('整理数学作业')
    expect(metaOf(fs, 'main')['title']).toBe('整理数学作业')

    const reopened = new SessionStore({ dir: SESSION_DIR, fs, writeDebounceMs: 0 })
    expect((await reopened.summaries()).find((item) => item.id === 'main')?.title).toBe(
      '整理数学作业',
    )
  })

  it('pending 与空会话只改内存：首条消息落盘时才写入 meta', async () => {
    const { store, fs } = setup()
    const id = await store.createSession()
    expect(await store.markTitlePending(id)).toBe(true)
    expect(await store.titleStateOf(id)).toEqual({ pending: true })
    expect((await fs.readdir(SESSION_DIR)).includes(`${id}.jsonl`)).toBe(false)

    await store.append(id, { role: 'user', content: '第一条需求' })
    await store.flush()
    expect(metaOf(fs, id)['titleState']).toBe('pending')

    expect(await store.setTitle(id, '整理第一条需求')).toBe(true)
    expect(metaOf(fs, id)['title']).toBe('整理第一条需求')
    expect(metaOf(fs, id)['titleState']).toBeUndefined()
  })

  it('标题写入幂等；已删会话不会被异步标题结果复活', async () => {
    const { store, fs } = setup()
    await store.append('gone', { role: 'user', content: '需求' })
    await store.setTitle('gone', '原标题')
    await store.remove('gone')

    await expect(store.setTitle('gone', '迟到标题')).resolves.toBe(false)
    await expect(store.markTitlePending('gone')).resolves.toBe(false)
    expect((await fs.readdir(SESSION_DIR)).includes('gone.jsonl')).toBe(false)
  })

  it('空会话标题为「新会话」', async () => {
    const { store } = setup()
    await store.clear('main')
    const summaries = await store.summaries()
    expect(summaries.find((item) => item.id === 'main')?.title).toBe('新会话')
  })

  it('activeId 命中时标记 active（渲染层也可自行判定）', async () => {
    const { store } = setup()
    await store.append('quick', { role: 'user', content: 'hi' })
    const summaries = await store.summaries('quick')
    expect(summaries.find((item) => item.id === 'quick')?.active).toBe(true)
  })

  it('按最后更新时间倒序排列', async () => {
    const { store } = setup()
    await store.append('older', { role: 'user', content: 'a' })
    // 直接控制时间戳，避免依赖真实时钟精度
    await store.append('newer', {
      role: 'user',
      content: 'b',
      createdAt: '2099-01-01T00:00:00.000Z',
    })
    const summaries = await store.summaries()
    expect(summaries[0]?.id).toBe('newer')
  })

  it('createSession 返回新 id 且不落空文件（首条消息才创建文件）', async () => {
    const { store, fs } = setup()
    const id = await store.createSession()
    expect(id.startsWith('chat-')).toBe(true)
    expect(await store.get(id)).toEqual([])
    // 还没写任何消息，磁盘上不该出现文件
    const files = await fs.readdir(SESSION_DIR)
    expect(files.some((name) => name === `${id}.jsonl`)).toBe(false)

    await store.append(id, { role: 'user', content: '第一条' })
    await store.flush()
    expect(await store.get(id)).toHaveLength(1)
  })

  it('两个 createSession 的 id 不同', async () => {
    const { store } = setup()
    const first = await store.createSession()
    const second = await store.createSession()
    expect(first).not.toBe(second)
  })

  it('persistEmptySession 让外部激活目标先进入会话列表，且仍是空会话', async () => {
    const { store, fs } = setup()
    const id = await store.createSession({ space: 'agent' })
    expect(await fs.exists(sessionFilePath(SESSION_DIR, id))).toBe(false)
    await store.persistEmptySession(id)
    expect(await fs.exists(sessionFilePath(SESSION_DIR, id))).toBe(true)
    expect(await store.listSessions()).toContain(id)
    expect(await store.get(id)).toEqual([])
  })
})

describe('SessionStore · 会话空间（docs/06 §4 会话三分，2026-09-30）', () => {
  it('createSession({ space: "work" }) 只写内存：列表立即按空间分组，空会话不落盘', async () => {
    const { store, fs } = setup()
    const id = await store.createSession({ space: 'work' })

    const summaries = await store.summaries()
    expect(summaries.find((item) => item.id === id)?.space).toBe('work')
    expect(store.spaceOf(id)).toBe('work')
    // 空会话不落盘（与不带 space 的 createSession 同一条不变量）
    const files = await fs.readdir(SESSION_DIR)
    expect(files.some((name) => name === `${id}.jsonl`)).toBe(false)

    // 首条消息落盘时 meta.space 随消息一起写入
    await store.append(id, { role: 'user', content: '第一条' })
    await store.flush()
    expect(metaOf(fs, id)['space']).toBe('work')
  })

  it('spaceOf 缺省归一为 agent；agent 空间不带键（缺省值不产生空值键）', async () => {
    const { store, fs } = setup()
    const id = await store.createSession({ space: 'agent' })

    expect(store.spaceOf('never-seen')).toBe('agent')
    expect(store.spaceOf(id)).toBe('agent')
    const summaries = await store.summaries()
    const item = summaries.find((entry) => entry.id === id)
    expect(item?.space).toBeUndefined()
    await store.append(id, { role: 'user', content: '第一条' })
    await store.flush()
    expect(metaOf(fs, id)['space']).toBeUndefined()
  })

  it('setSpace 往返：写入 work、改回 agent 删键；幂等不重复写盘', async () => {
    const { store, fs } = setup()
    await store.append('s1', { role: 'user', content: 'a' })
    await store.flush()

    await store.setSpace('s1', 'work')
    expect(store.spaceOf('s1')).toBe('work')
    expect(metaOf(fs, 's1')['space']).toBe('work')

    await store.setSpace('s1', 'work') // 幂等
    await store.setSpace('s1', 'agent')
    expect(store.spaceOf('s1')).toBe('agent')
    expect(metaOf(fs, 's1')['space']).toBeUndefined()

    // 重新从磁盘装载仍能读出空间
    await store.setSpace('s1', 'work')
    await store.flush()
    const reopened = new SessionStore({ dir: SESSION_DIR, fs, writeDebounceMs: 0 })
    await reopened.append('s1', { role: 'user', content: 'b' })
    expect(reopened.spaceOf('s1')).toBe('work')
  })

  it('setSpace 非法值抛错； summaries 对未标记会话不带 space 键', async () => {
    const { store } = setup()
    await expect(store.setSpace('s1', 'code' as never)).rejects.toThrow()
    await store.append('s1', { role: 'user', content: 'a' })
    const summaries = await store.summaries()
    expect(summaries.find((item) => item.id === 's1')?.space).toBeUndefined()
  })
})

describe('SessionStore · 真删除会话（chat:deleteSession，docs/08 会话管理页）', () => {
  it('remove 删掉盘上文件并清空内存态，删完不再出现在列表里', async () => {
    const { store, fs } = setup()
    await store.append('s1', { role: 'user', content: 'a' })
    await store.flush()
    expect((await fs.readdir(SESSION_DIR)).includes('s1.jsonl')).toBe(true)

    await store.remove('s1')
    expect((await fs.readdir(SESSION_DIR)).includes('s1.jsonl')).toBe(false)
    expect(await store.listSessions()).not.toContain('s1')
    expect((await store.summaries()).some((item) => item.id === 's1')).toBe(false)
  })

  it('remove 撤掉防抖定时器与脏标记：删完不会被待写状态「写回来」', async () => {
    const { store, fs } = setup()
    await store.append('s1', { role: 'user', content: 'a' })
    // 不 flush：此刻脏标记与防抖定时器都挂着（这正是「删了又回来」的现场）
    await store.remove('s1')
    await store.flush()
    expect((await fs.readdir(SESSION_DIR)).includes('s1.jsonl')).toBe(false)
  })

  it('remove 幂等：文件不存在（从未落盘的空会话）不报错', async () => {
    const { store } = setup()
    await expect(store.remove('never-written')).resolves.toBeUndefined()
  })

  it('remove 清掉 meta 绑定：删掉再同名重建（重新 append）不残留项目 / 空间', async () => {
    const { store, fs } = setup()
    await store.append('s1', { role: 'user', content: 'a' })
    await store.setProject('s1', 'proj-1')
    await store.setSpace('s1', 'work')
    await store.remove('s1')

    // 同名会话重新出现时读的是新文件（旧 meta 不残留）
    await store.append('s1', { role: 'user', content: 'b' })
    await store.flush()
    expect(store.projectOf('s1')).toBeUndefined()
    expect(store.spaceOf('s1')).toBe('agent')
    expect(metaOf(fs, 's1')['projectId']).toBeUndefined()
    expect(metaOf(fs, 's1')['space']).toBeUndefined()
  })
})

describe('SessionStore · 读盘错误两态（P2-01）与删除竞态（P2-02）', () => {
  /** 可注入一次读盘异常的会话文件系统（`TestFileSystem.readFile` 只能用 ENOENT 表达缺失） */
  class FlakyReadFileSystem extends TestFileSystem {
    failNextRead: Error | undefined

    override readFile(path: string): Promise<string> {
      const error = this.failNextRead
      if (error !== undefined) {
        this.failNextRead = undefined
        return Promise.reject(error)
      }
      return super.readFile(path)
    }
  }

  /** 可让下一次写盘挂在闸门上的会话文件系统（造「在途写盘」现场） */
  class GatedWriteFileSystem extends TestFileSystem {
    gateHit = false
    private gate: Promise<void> | undefined

    /** 挂起下一次 `writeFileAtomic`，返回放行函数 */
    blockNextWrite(): () => void {
      let release: () => void = () => undefined
      this.gate = new Promise<void>((resolve) => {
        release = resolve
      })
      return release
    }

    override async writeFileAtomic(path: string, content: string): Promise<void> {
      const gate = this.gate
      this.gate = undefined
      if (gate !== undefined) {
        this.gateHit = true
        await gate
      }
      return super.writeFileAtomic(path, content)
    }
  }

  /** 轮询等待条件成立（超时即抛，避免"条件其实没达成"的假绿） */
  async function waitFor(predicate: () => boolean, timeoutMs = 500): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error('等待条件超时')
      await new Promise((resolve) => setTimeout(resolve, 1))
    }
  }

  const seedPath = (id: string): string => legacySessionFilePath(SESSION_DIR, id)
  const seedFile = (id: string): string =>
    JSON.stringify({
      version: 2,
      sessionId: id,
      updatedAt: '2025-01-01T00:00:00.000Z',
      messages: [message('user', '历史提问')],
    })
  const storedMessages = (fs: TestFileSystem, id: string): string[] => {
    const parsed = readFile(fs, id) as { messages?: unknown }
    return Array.isArray(parsed.messages)
      ? (parsed.messages as StoredMessage[]).map((item) => item.content)
      : []
  }

  it('读盘抛非 ENOENT 错误（EPERM）：上抛而不返回空快照，下次访问重试仍读回历史', async () => {
    const fs = new FlakyReadFileSystem({ [seedPath('main')]: seedFile('main') })
    const store = new SessionStore({ dir: SESSION_DIR, fs, writeDebounceMs: 0, maxMessages: 5 })
    const eperm = Object.assign(new Error('EPERM: operation not permitted, open main.json'), {
      code: 'EPERM',
    })

    fs.failNextRead = eperm
    await expect(store.get('main')).rejects.toThrow(/EPERM/)
    // 关键：没有把「读错误」当成「文件不存在」——盘上数据一条没动，也没触发写盘
    expect(storedMessages(fs, 'main')).toEqual(['历史提问'])
    expect(fs.writeLog).toEqual([])

    // 下一次访问重新读盘：拿到的是磁盘上的真实历史（而不是被置位的空快照）
    expect((await store.get('main')).map((item) => item.content)).toEqual(['历史提问'])
  })

  it('读盘错误期间 append：不落盘（更谈不上用空快照覆盖磁盘历史）', async () => {
    const fs = new FlakyReadFileSystem({ [seedPath('main')]: seedFile('main') })
    const store = new SessionStore({ dir: SESSION_DIR, fs, writeDebounceMs: 0, maxMessages: 5 })
    fs.failNextRead = Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' })

    await expect(store.append('main', { role: 'user', content: '新消息' })).rejects.toThrow(/EBUSY/)
    await store.flush()
    expect(fs.writeLog).toEqual([])
    expect(storedMessages(fs, 'main')).toEqual(['历史提问'])

    // 读盘恢复后追加：磁盘历史与新消息都在（旧写法会把文件覆盖成「只有新消息」）
    await store.append('main', { role: 'user', content: '新消息' })
    await store.flush()
    expect(storedMessages(fs, 'main')).toEqual(['历史提问', '新消息'])
  })

  it('在途写盘期间 remove：文件保持已删除（不被在途那次写重建）', async () => {
    const fs = new GatedWriteFileSystem()
    const store = new SessionStore({ dir: SESSION_DIR, fs, writeDebounceMs: 0, maxMessages: 5 })

    const release = fs.blockNextWrite()
    const appending = store.append('s1', { role: 'user', content: 'a' })
    await waitFor(() => fs.gateHit) // 写盘已进入 writeFileAtomic（脏标记检查早已通过）

    const removing = store.remove('s1')
    release()
    await appending
    await removing

    expect(fs.files.has(seedPath('s1'))).toBe(false)
    // 之后的 flush 也不会把它写回来（脏标记与在途写都收干净了）
    await store.flush()
    expect(fs.files.has(seedPath('s1'))).toBe(false)
    expect(await store.listSessions()).not.toContain('s1')
  })

  it('在途写盘失败 + 并发 remove：不把已删会话写回空文件（脏标记不再复亮）', async () => {
    /** 下一次 `writeFileAtomic` 直接抛错（造「在途写失败」），其余照常 */
    class FailingWriteFileSystem extends TestFileSystem {
      failNextWrite = false
      override async writeFileAtomic(path: string, content: string): Promise<void> {
        if (this.failNextWrite) {
          this.failNextWrite = false
          throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
        }
        return super.writeFileAtomic(path, content)
      }
    }
    const fs = new FailingWriteFileSystem({ [seedPath('main')]: seedFile('main') })
    const store = new SessionStore({ dir: SESSION_DIR, fs, writeDebounceMs: 0, maxMessages: 5 })

    fs.failNextWrite = true
    await store.append('main', { role: 'user', content: '新消息' })
    await store.remove('main')
    // `remove` 之后 flush：写盘失败那次**不得**把 id 重新点亮成脏（否则会用空
    // messages 把已删会话重建出来 ——「删了又回来」的另一半）
    await store.flush()
    expect(fs.files.has(seedPath('main'))).toBe(false)
    expect(await store.listSessions()).not.toContain('main')
  })

  it('读盘在途时 remove：读盘完成后不把已删会话复活（幽灵条目）', async () => {
    /** 让下一次 `readFile` 挂在闸门上的会话文件系统（造「在途读盘」现场） */
    class GatedReadFileSystem extends TestFileSystem {
      gateHit = false
      private gate: Promise<void> | undefined

      blockNextRead(): () => void {
        let release: () => void = () => undefined
        this.gate = new Promise<void>((resolve) => {
          release = resolve
        })
        return release
      }

      override async readFile(path: string): Promise<string> {
        const gate = this.gate
        this.gate = undefined
        if (gate !== undefined) {
          this.gateHit = true
          await gate
        }
        return super.readFile(path)
      }
    }
    const fs = new GatedReadFileSystem({ [seedPath('main')]: seedFile('main') })
    const store = new SessionStore({ dir: SESSION_DIR, fs, writeDebounceMs: 0, maxMessages: 5 })

    const release = fs.blockNextRead()
    const reading = store.get('main')
    await waitFor(() => fs.gateHit)

    const removing = store.remove('main')
    release() // 读盘现在才完成 —— 结果必须被丢弃
    await reading
    await removing

    expect(fs.files.has(seedPath('main'))).toBe(false)
    expect(await store.listSessions()).not.toContain('main')
    // 内存里也没有那份被复活的历史：再次访问按「文件不存在」给出空会话
    expect(await store.get('main')).toEqual([])
  })

  it('summaries() 逐条隔离：单个会话读盘失败只跳过它，不拖垮整张列表', async () => {
    const fs = new FlakyReadFileSystem({
      [seedPath('main')]: seedFile('main'),
      [seedPath('other')]: seedFile('other'),
    })
    const store = new SessionStore({ dir: SESSION_DIR, fs, writeDebounceMs: 0, maxMessages: 5 })
    fs.failNextRead = Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' })

    // 第一条（id 排序在前的 main）失败被跳过，其它的照常返回 —— 而不是整表 reject
    expect((await store.summaries()).map((item) => item.id)).toEqual(['other'])
    // 只是「这一次跳过」：下次访问自愈（读错误仍然不产生空快照冲盘）
    expect((await store.summaries()).map((item) => item.id).sort()).toEqual(['main', 'other'])
  })

  it('summaries() 不把未装载会话的消息常驻内存；第二次命中摘要缓存不重复读盘', async () => {
    const fs = new CountingFileSystem({
      [seedPath('a')]: seedFile('a'),
      [seedPath('b')]: seedFile('b'),
    })
    const store = new SessionStore({ dir: SESSION_DIR, fs, writeDebounceMs: 0, maxMessages: 5 })

    expect((await store.summaries()).map((item) => item.id).sort()).toEqual(['a', 'b'])
    // 只为算摘要临时装载过，算完立刻释放：内存里不保留任何会话消息
    expect(store.loadedSessionCount).toBe(0)

    const readsAfterFirst = fs.readCount
    expect((await store.summaries()).map((item) => item.id).sort()).toEqual(['a', 'b'])
    // 摘要缓存命中：第二次不再读盘
    expect(fs.readCount).toBe(readsAfterFirst)
  })

  it('持久化摘要索引：重启后冷缓存直接从索引生成列表，损坏或过期时回退重建', async () => {
    const fs = new CountingFileSystem({})
    const first = new SessionStore({ dir: SESSION_DIR, fs, writeDebounceMs: 0, maxMessages: 5 })
    await first.append('alpha', { role: 'user', content: '第一条问题' })
    await first.append('alpha', { role: 'assistant', content: '回答' })
    await first.append('beta', { role: 'user', content: '第二个会话' })
    await first.setArchived('beta', true)
    await first.flush()
    expect(fs.files.has(join(SESSION_DIR, SESSION_SUMMARY_INDEX_FILE))).toBe(true)
    // 索引不是 `.json` 结尾的会话 id 文件，不会混进 listSessions
    expect(await first.listSessions()).toEqual(['alpha', 'beta'])

    // 冷缓存重启：除索引外不读任何会话正文文件
    const readPaths: string[] = []
    const origRead = fs.readFile.bind(fs)
    fs.readFile = (path: string) => {
      readPaths.push(path)
      return origRead(path)
    }
    const second = new SessionStore({ dir: SESSION_DIR, fs, writeDebounceMs: 0, maxMessages: 5 })
    const summaries = await second.summaries()
    expect(summaries.find((s) => s.id === 'alpha')).toMatchObject({
      title: '第一条问题',
      messageCount: 2,
    })
    expect(summaries.find((s) => s.id === 'beta')?.archived).toBe(true)
    expect(readPaths.filter((p) => !p.endsWith(SESSION_SUMMARY_INDEX_FILE))).toEqual([])

    // 外部直接改会话文件（mtime 变化）：索引自动失效并读正文更新
    const alphaPath = sessionFilePath(SESSION_DIR, 'alpha')
    const currentRaw = fs.files.get(alphaPath) ?? ''
    fs.writeFileAtomic(
      alphaPath,
      `${currentRaw}${JSON.stringify({ type: 'message', message: message('user', '外部新增') })}\n`,
    )
    const third = new SessionStore({ dir: SESSION_DIR, fs, writeDebounceMs: 0, maxMessages: 5 })
    expect((await third.summaries()).find((s) => s.id === 'alpha')?.messageCount).toBe(3)

    // 索引文件损坏：回退正文重建并修复索引
    fs.files.set(join(SESSION_DIR, SESSION_SUMMARY_INDEX_FILE), '{broken')
    const fourth = new SessionStore({ dir: SESSION_DIR, fs, writeDebounceMs: 0, maxMessages: 5 })
    expect((await fourth.summaries()).map((s) => s.id).sort()).toEqual(['alpha', 'beta'])
    expect(() =>
      JSON.parse(fs.files.get(join(SESSION_DIR, SESSION_SUMMARY_INDEX_FILE)) ?? ''),
    ).not.toThrow()

    // 删除会话同步清索引；写正文失败不更新索引
    await fourth.remove('beta')
    expect(await fourth.listSessions()).toEqual(['alpha'])
    const fifth = new SessionStore({ dir: SESSION_DIR, fs, writeDebounceMs: 0, maxMessages: 5 })
    expect((await fifth.summaries()).map((s) => s.id)).toEqual(['alpha'])
  })

  it('超过 maxLoadedSessions 的干净会话被淘汰，重读后内容不丢', async () => {
    const store = new SessionStore({
      dir: SESSION_DIR,
      fs: new TestFileSystem(),
      writeDebounceMs: 0,
      maxMessages: 5,
      maxLoadedSessions: 1,
      loadedIdleMs: 0,
    })
    await store.append('a', { role: 'user', content: 'A' })
    await store.flush()
    await store.append('b', { role: 'user', content: 'B' })
    await store.flush()

    // 装载 b 时容量超 1，a 干净且空闲 → 被淘汰；b 保留
    expect(store.loadedSessionCount).toBe(1)
    // 再次访问 a 自动重读，内容不丢
    expect((await store.get('a')).map((item) => item.content)).toEqual(['A'])
  })
})

/** 读回某会话文件的原始 JSON（断言落盘形状用） */
function readFile(fs: TestFileSystem, id: string): Record<string, unknown> {
  const current = fs.files.get(sessionFilePath(SESSION_DIR, id))
  const raw = current ?? fs.files.get(legacySessionFilePath(SESSION_DIR, id))
  expect(raw).toBeDefined()
  if (current === undefined) return JSON.parse(raw ?? '{}') as Record<string, unknown>
  const messages: StoredMessage[] = []
  let meta: Record<string, unknown> = {}
  let asks: unknown[] = []
  let header: Record<string, unknown> = {}
  for (const line of (raw ?? '').split('\n')) {
    if (line.trim() === '') continue
    const record = JSON.parse(line) as Record<string, unknown>
    if (record['type'] === 'header') header = record
    if (record['type'] === 'message') messages.push(record['message'] as StoredMessage)
    if (record['type'] === 'meta') {
      meta = record['meta'] as Record<string, unknown>
      asks = record['asks'] as unknown[]
    }
  }
  return {
    version: header['version'],
    sessionId: header['sessionId'],
    messages,
    meta,
    asks,
  }
}

function metaOf(fs: TestFileSystem, id: string): Record<string, unknown> {
  return (readFile(fs, id)['meta'] ?? {}) as Record<string, unknown>
}

function isEmptyRecord(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).length === 0
  )
}

/**
 * 计数文件系统：只统计 `readFile` 次数（断言"并发首读共享同一次读盘"）。
 *
 * 用子类而不是 spy 包一层：`ensureLoaded` 是私有方法，能观察到的只有真实调用次数，
 * 而 `readFile` 是读盘路径上唯一必经且无副作用的观测点。
 */
class CountingFileSystem extends TestFileSystem {
  readCount = 0

  override readFile(path: string): Promise<string> {
    this.readCount += 1
    return super.readFile(path)
  }
}

describe('SessionStore · 并发首读（in-flight 去重，docs/06 §4）', () => {
  it('并发首读 + append：磁盘历史与刚追加的消息都不能丢', async () => {
    const path = legacySessionFilePath(SESSION_DIR, 'main')
    const { store, fs } = setup({
      [path]: JSON.stringify({
        version: 2,
        sessionId: 'main',
        updatedAt: '2025-01-01T00:00:00.000Z',
        messages: [message('user', '历史提问'), message('assistant', '历史回答')],
      }),
    })

    // 两个调用同时进入首读窗口：get 发起读盘，append 必须等同一份读盘结果
    const [loaded, appended] = await Promise.all([
      store.get('main'),
      store.append('main', { role: 'user', content: '并发追加' }),
    ])
    expect(appended.content).toBe('并发追加')
    // 并发那次 get 的返回不约束顺序（它可能先于 append 完成），但历史一条都不能少
    expect(loaded.map((item) => item.content)).toEqual(
      expect.arrayContaining(['历史提问', '历史回答']),
    )

    // 关键断言：后续读取既有磁盘历史、也有并发追加的那条
    const after = await store.get('main')
    expect(after.map((item) => item.content)).toEqual(['历史提问', '历史回答', '并发追加'])

    // 落盘快照同样两条都在：旧写法会用"读盘那一刻的空快照"把磁盘历史改写掉
    await store.flush()
    const persisted = readFile(fs, 'main') as unknown as { messages: StoredMessage[] }
    expect(persisted.messages.map((item) => item.content)).toEqual([
      '历史提问',
      '历史回答',
      '并发追加',
    ])
  })

  it('并发两次 get 只触发一次读盘，且后续 get 命中缓存', async () => {
    const path = legacySessionFilePath(SESSION_DIR, 'main')
    const fs = new CountingFileSystem({
      [path]: JSON.stringify({
        version: 2,
        sessionId: 'main',
        updatedAt: '2025-01-01T00:00:00.000Z',
        messages: [message('user', '只读一次')],
      }),
    })
    const store = new SessionStore({ dir: SESSION_DIR, fs, writeDebounceMs: 0, maxMessages: 5 })

    const [first, second] = await Promise.all([store.get('main'), store.get('main')])
    expect(first.map((item) => item.content)).toEqual(['只读一次'])
    expect(second.map((item) => item.content)).toEqual(['只读一次'])
    // 探测 v8、读取旧源文件、迁移后回读校验各一次；并发调用仍共享同一轮加载。
    expect(fs.readCount).toBe(3)

    // 读盘完成后已置 loaded：第三次读取纯命中缓存
    expect((await store.get('main')).map((item) => item.content)).toEqual(['只读一次'])
    expect(fs.readCount).toBe(3)
  })
})

describe('SessionStore · 会话 meta 与归档（chat:archiveSession，docs/06 §4）', () => {
  it('归档写盘可往返：重新从磁盘装载仍带 archived 与 archivedAt', async () => {
    const { store, fs } = setup()
    await store.append('quick', { role: 'user', content: 'hi' })
    await store.setArchived('quick', true)

    // setArchived 是 await 写盘的（不靠 300ms 防抖），因此此刻盘上已是最终内容
    const persisted = readFile(fs, 'quick')
    expect(persisted['version']).toBe(8)
    expect(metaOf(fs, 'quick')['archived']).toBe(true)
    expect(typeof metaOf(fs, 'quick')['archivedAt']).toBe('string')

    // 模拟重启：同一份磁盘内容、新的 store 实例
    const reloaded = new SessionStore({
      dir: SESSION_DIR,
      fs,
      writeDebounceMs: 0,
      maxMessages: 5,
    })
    expect((await reloaded.summaries()).find((item) => item.id === 'quick')?.archived).toBe(true)
    expect(await reloaded.get('quick')).toHaveLength(1)
    expect(await reloaded.get('quick')).toMatchObject([{ content: 'hi' }])
  })

  it('v1 老文件（无 meta）宽容读出：视为未归档，消息一条不少', async () => {
    const path = legacySessionFilePath(SESSION_DIR, 'main')
    const { store, fs } = setup({
      [path]: JSON.stringify({
        version: 1,
        sessionId: 'main',
        updatedAt: '2025-01-01T00:00:00.000Z',
        messages: [message('user', '老提问'), message('assistant', '老回答')],
      }),
    })
    const messages = await store.get('main')
    expect(messages.map((item) => item.content)).toEqual(['老提问', '老回答'])
    const main = (await store.summaries()).find((item) => item.id === 'main')
    expect(main?.archived).toBeUndefined()
    // 首次访问迁移为 v8；旧 v1 文件原位保留，回退版本仍可读取。
    expect(fs.writeLog.filter((path) => path.endsWith('.jsonl'))).toHaveLength(1)
    expect(readFile(fs, 'main')['version']).toBe(8)
    expect(
      JSON.parse(fs.files.get(legacySessionFilePath(SESSION_DIR, 'main')) ?? '{}').version,
    ).toBe(1)
  })

  it('setArchived 幂等：状态未变不写盘（归档与取消归档两侧都是）', async () => {
    const { store, fs } = setup()
    const sessionWrites = (): number =>
      fs.writeLog.filter((p) => p.endsWith('.jsonl')).length +
      fs.appendLog.filter((p) => p.endsWith('.jsonl')).length
    await store.append('quick', { role: 'user', content: 'a' })
    await store.setArchived('quick', true)
    const afterArchive = sessionWrites()

    await store.setArchived('quick', true)
    expect(sessionWrites()).toBe(afterArchive)
    expect(typeof metaOf(fs, 'quick')['archivedAt']).toBe('string')

    await store.setArchived('quick', false)
    expect(sessionWrites()).toBe(afterArchive + 1)
    const afterUnarchive = sessionWrites()
    await store.setArchived('quick', false)
    expect(sessionWrites()).toBe(afterUnarchive)
  })

  it('取消归档会清掉 archivedAt（不留空值）', async () => {
    const { store, fs } = setup()
    await store.append('quick', { role: 'user', content: 'a' })
    await store.setArchived('quick', true)
    await store.setArchived('quick', false)

    const meta = metaOf(fs, 'quick')
    expect(meta['archived']).toBe(false)
    expect(meta['archivedAt']).toBeUndefined()
    expect((await store.summaries()).find((item) => item.id === 'quick')?.archived).toBe(false)
  })

  it('归档从未落盘的空会话：写出只含 meta、messages 为空的文件（归档需要落点）', async () => {
    const { store, fs } = setup()
    await store.setArchived('empty-one', true)

    const persisted = readFile(fs, 'empty-one')
    expect(persisted['version']).toBe(8)
    expect(persisted['messages']).toEqual([])
    expect(metaOf(fs, 'empty-one')['archived']).toBe(true)
    expect((await store.summaries()).find((item) => item.id === 'empty-one')?.title).toBe('新会话')

    // 取消归档一个从未归档过的会话被幂等挡住：不写盘、也不凭空造出文件
    const before = fs.writeLog.length
    await store.setArchived('never-archived', false)
    expect(fs.writeLog.length).toBe(before)
    expect(fs.files.has(sessionFilePath(SESSION_DIR, 'never-archived'))).toBe(false)
  })

  it('归档不改变排序：仍按 updatedAt 倒序，归档会话照常留在列表里', async () => {
    const { store } = setup()
    await store.append('older', {
      role: 'user',
      content: 'a',
      createdAt: '2020-01-01T00:00:00.000Z',
    })
    await store.append('newer', {
      role: 'user',
      content: 'b',
      createdAt: '2099-01-01T00:00:00.000Z',
    })
    await store.setArchived('older', true)

    const summaries = await store.summaries()
    // 归档不做过滤、也不参与排序（分组是渲染层的事）
    expect(summaries.map((item) => item.id)).toEqual(['newer', 'older'])
    expect(summaries.find((item) => item.id === 'older')?.archived).toBe(true)
    expect(summaries.find((item) => item.id === 'older')?.messageCount).toBe(1)
    expect(summaries.find((item) => item.id === 'newer')?.archived).toBeUndefined()
  })

  it('meta 畸形（字符串 / 数字 / 数组）时消息照旧读出，视为未归档且不触发损坏备份', async () => {
    const badString = legacySessionFilePath(SESSION_DIR, 'bad-string')
    const badNumber = legacySessionFilePath(SESSION_DIR, 'bad-number')
    const badArray = legacySessionFilePath(SESSION_DIR, 'bad-array')
    const { store, fs, logger } = setup({
      [badString]: JSON.stringify({
        version: 2,
        sessionId: 'bad-string',
        updatedAt: '2025-01-01T00:00:00.000Z',
        messages: [message('user', '消息还在')],
        meta: 'x',
      }),
      [badNumber]: JSON.stringify({
        version: 2,
        sessionId: 'bad-number',
        updatedAt: '2025-01-01T00:00:00.000Z',
        messages: [message('user', '消息还在')],
        meta: 42,
      }),
      [badArray]: JSON.stringify({
        version: 2,
        sessionId: 'bad-array',
        updatedAt: '2025-01-01T00:00:00.000Z',
        messages: [message('user', '消息还在')],
        meta: [{ archived: true }],
      }),
    })

    for (const id of ['bad-string', 'bad-number', 'bad-array']) {
      expect((await store.get(id)).map((item) => item.content)).toEqual(['消息还在'])
      expect((await store.summaries()).find((item) => item.id === id)?.archived).toBeUndefined()
    }
    // 只归化为空 meta：不备份、不重建（那会丢消息）
    expect([...fs.files.keys()].filter((item) => item.includes('.corrupt-'))).toEqual([])
    expect(logger.entries.some((line) => line.includes('会话文件解析失败'))).toBe(false)
  })

  it('clear 清空消息但不抹掉归档状态（已装载与未装载两条路径）', async () => {
    const { store, fs } = setup()
    await store.append('quick', { role: 'user', content: 'a' })
    await store.setArchived('quick', true)
    await store.clear('quick')
    expect(await store.get('quick')).toEqual([])
    expect(readFile(fs, 'quick')['messages']).toEqual([])
    expect(metaOf(fs, 'quick')['archived']).toBe(true)
  })

  it('clear 一个尚未装载过的会话时会先读回盘上 meta（不静默丢归档）', async () => {
    const path = legacySessionFilePath(SESSION_DIR, 'main')
    const { store, fs } = setup({
      [path]: JSON.stringify({
        version: 2,
        sessionId: 'main',
        updatedAt: '2025-01-01T00:00:00.000Z',
        messages: [message('user', '历史提问')],
        meta: { archived: true, archivedAt: '2025-01-01T00:00:00.000Z' },
      }),
    })
    await store.clear('main')
    expect(await store.get('main')).toEqual([])
    expect(metaOf(fs, 'main')['archived']).toBe(true)
    expect(metaOf(fs, 'main')['archivedAt']).toBe('2025-01-01T00:00:00.000Z')
  })
})

describe('SessionStore · 会话绑定项目（chat:setSessionProject，docs/06 §5.1）', () => {
  it('setProject 写盘可往返：重启后 projectOf / summaries 仍带 projectId', async () => {
    const { store, fs } = setup()
    await store.append('quick', { role: 'user', content: 'hi' })
    await store.setProject('quick', 'proj-1')

    // setProject 是 await 写盘的（不靠 300ms 防抖），因此此刻盘上已是最终内容
    expect(metaOf(fs, 'quick')['projectId']).toBe('proj-1')
    expect(store.projectOf('quick')).toBe('proj-1')

    // 模拟重启：同一份磁盘内容、新的 store 实例
    const reloaded = new SessionStore({
      dir: SESSION_DIR,
      fs,
      writeDebounceMs: 0,
      maxMessages: 5,
    })
    expect(await reloaded.projectIdOf('quick')).toBe('proj-1')
    expect((await reloaded.summaries()).find((item) => item.id === 'quick')?.projectId).toBe(
      'proj-1',
    )
    expect(await reloaded.get('quick')).toHaveLength(1)
  })

  it('空串清除绑定且不留空键；幂等（同值 / 双重清除）不写盘', async () => {
    const { store, fs } = setup()
    await store.setProject('quick', 'proj-1')
    const afterBind = fs.writeLog.length

    // 同值幂等
    await store.setProject('quick', 'proj-1')
    expect(fs.writeLog.length).toBe(afterBind)

    await store.setProject('quick', '')
    const afterClear = fs.writeLog.length
    const meta = metaOf(fs, 'quick')
    expect('projectId' in meta).toBe(false)
    expect(store.projectOf('quick')).toBeUndefined()

    // 双重清除幂等：undefined 与 '' 都算「未绑定」，不算变更
    await store.setProject('quick', '')
    await store.setProject('quick', '   ')
    expect(fs.writeLog.length).toBe(afterClear)
  })

  it('未绑定会话 projectOf / projectIdOf 返回 undefined，summaries 不含 projectId 键', async () => {
    const { store } = setup()
    await store.append('quick', { role: 'user', content: 'hi' })

    expect(store.projectOf('quick')).toBeUndefined()
    expect(await store.projectIdOf('quick')).toBeUndefined()
    const summary = (await store.summaries()).find((item) => item.id === 'quick')
    expect(summary?.projectId).toBeUndefined()
    expect('projectId' in (summary ?? {})).toBe(false)
  })

  it('老文件（meta 无 projectId）宽容读出：视为未绑定，只读不重写', async () => {
    const path = legacySessionFilePath(SESSION_DIR, 'main')
    const { store, fs } = setup({
      [path]: JSON.stringify({
        version: 2,
        sessionId: 'main',
        updatedAt: '2025-01-01T00:00:00.000Z',
        messages: [message('user', '历史提问')],
        meta: { archived: true },
      }),
    })

    expect(await store.projectIdOf('main')).toBeUndefined()
    expect(fs.writeLog.filter((path) => path.endsWith('.jsonl'))).toHaveLength(1)
    // 新日志是 v8，旧文件原位保留且仍是它自己的 v2。
    expect(readFile(fs, 'main')['version']).toBe(8)
    expect(JSON.parse(fs.files.get(path) ?? '{}').version).toBe(2)
  })

  it('绑定与归档共用同一份 meta：各改各的字段互不覆盖', async () => {
    const { store, fs } = setup()
    await store.append('quick', { role: 'user', content: 'hi' })
    await store.setProject('quick', 'proj-1')
    await store.setArchived('quick', true)

    const meta = metaOf(fs, 'quick')
    expect(meta['projectId']).toBe('proj-1')
    expect(meta['archived']).toBe(true)

    // 清除绑定不动归档
    await store.setProject('quick', '')
    expect(metaOf(fs, 'quick')['archived']).toBe(true)
  })
})

describe('SessionStore · 远程会话管理（centerVisible / permissionMode，docs/12 §6.3）', () => {
  it('setCenterVisible 写盘可往返：重启后 summaries 仍带 centerVisible=false', async () => {
    const { store, fs } = setup()
    await store.append('center-abc', { role: 'user', content: '远程提问' })
    await store.setCenterVisible('center-abc', false)

    expect(metaOf(fs, 'center-abc')['centerVisible']).toBe(false)

    // 模拟重启：同一份磁盘内容、新的 store 实例
    const reloaded = new SessionStore({
      dir: SESSION_DIR,
      fs,
      writeDebounceMs: 0,
      maxMessages: 5,
    })
    const summary = (await reloaded.summaries()).find((item) => item.id === 'center-abc')
    expect(summary?.centerVisible).toBe(false)
    expect(await reloaded.get('center-abc')).toHaveLength(1)
  })

  it('setCenterVisible 置回可见删键且不留 true 空值；缺省可见时幂等不写盘', async () => {
    const { store, fs } = setup()
    // 缺省（undefined）= 可见：置 true 不算变更，不写盘
    await store.setCenterVisible('center-abc', true)
    expect(fs.writeLog).toHaveLength(0)

    await store.setCenterVisible('center-abc', false)
    const afterHide = fs.writeLog.length
    // 同值幂等
    await store.setCenterVisible('center-abc', false)
    expect(fs.writeLog.length).toBe(afterHide)

    await store.setCenterVisible('center-abc', true)
    const meta = metaOf(fs, 'center-abc')
    expect('centerVisible' in meta).toBe(false)
    expect(
      (await store.summaries()).find((item) => item.id === 'center-abc')?.centerVisible,
    ).toBeUndefined()
  })

  it('setPermissionMode 写盘可往返 + summaries 带键；同值幂等；非法值抛错', async () => {
    const { store, fs } = setup()
    await store.setPermissionMode('center-abc', 'readonly')
    expect(metaOf(fs, 'center-abc')['permissionMode']).toBe('readonly')
    expect(await store.permissionModeOf('center-abc')).toBe('readonly')
    expect((await store.summaries()).find((item) => item.id === 'center-abc')?.permissionMode).toBe(
      'readonly',
    )

    // 幂等：同档位不写盘
    const afterFirst = fs.writeLog.length
    await store.setPermissionMode('center-abc', 'readonly')
    expect(fs.writeLog.length).toBe(afterFirst)

    // 非法档位：宁可抛错也不静默落一个"看起来成功实则没生效"的覆盖
    await expect(store.setPermissionMode('center-abc', 'yolo' as never)).rejects.toThrow(
      /非法的权限档位/,
    )
    // 换档仍可继续
    await store.setPermissionMode('center-abc', 'auto')
    expect(await store.permissionModeOf('center-abc')).toBe('auto')
  })

  it('老文件缺字段宽容读出：centerVisible / permissionMode 不带键（缺省可见 / 跟随全局），畸形档位归化为未覆盖', async () => {
    const path = legacySessionFilePath(SESSION_DIR, 'center-old')
    const { store, fs } = setup({
      [path]: JSON.stringify({
        version: 2,
        sessionId: 'center-old',
        updatedAt: '2025-01-01T00:00:00.000Z',
        messages: [message('user', '历史提问')],
        meta: { permissionMode: 'yolo', archived: true },
      }),
    })

    expect(await store.permissionModeOf('center-old')).toBeUndefined()
    const summary = (await store.summaries()).find((item) => item.id === 'center-old')
    expect(summary?.centerVisible).toBeUndefined()
    expect(summary?.permissionMode).toBeUndefined()
    expect('permissionMode' in (summary ?? {})).toBe(false)
    // 宽容归化后迁移一次；旧文件原位保留。
    expect(fs.writeLog.filter((path) => path.endsWith('.jsonl'))).toHaveLength(1)
  })

  it('visibility / permissionMode 与既有 meta 字段共用同一份 meta：互不覆盖', async () => {
    const { store, fs } = setup()
    await store.setCenterVisible('center-abc', false)
    await store.setPermissionMode('center-abc', 'confirm')
    await store.setProject('center-abc', 'proj-1')
    await store.setArchived('center-abc', true)

    const meta = metaOf(fs, 'center-abc')
    expect(meta['centerVisible']).toBe(false)
    expect(meta['permissionMode']).toBe('confirm')
    expect(meta['projectId']).toBe('proj-1')
    expect(meta['archived']).toBe(true)

    // 改可见性不动权限覆盖
    await store.setCenterVisible('center-abc', true)
    expect(metaOf(fs, 'center-abc')['permissionMode']).toBe('confirm')
  })
})

describe('SessionStore · 会话级模型覆盖（chat:setSessionModel，docs/06 §3）', () => {
  it('setModelOverride 写盘可往返：重启后 modelOverrideOf / summaries 仍带 llm', async () => {
    const { store, fs } = setup({
      [`${SESSION_DIR}\\s1.json`]: JSON.stringify({
        version: 3,
        sessionId: 's1',
        updatedAt: '2025-01-01T00:00:00.000Z',
        messages: [message('user', '你好')],
      }),
    })
    await store.setModelOverride('s1', { providerId: 'p1', model: 'm-a' })
    expect(metaOf(fs, 's1')['llm']).toEqual({ providerId: 'p1', model: 'm-a' })

    // 重新构造 store（模拟重启）：从磁盘装载后仍读得到覆盖
    const fs2 = new TestFileSystem({ ...Object.fromEntries(fs.files) })
    const store2 = new SessionStore({ dir: SESSION_DIR, fs: fs2, writeDebounceMs: 0 })
    // 同步读依赖「会话已装载」这条装配不变量（内核 send 前的会话列表拉取），先 get 装载
    await store2.get('s1')
    expect(store2.modelOverrideOf('s1')).toEqual({ providerId: 'p1', model: 'm-a' })
    const summaries = await store2.summaries()
    expect(summaries.find((item) => item.id === 's1')?.llm).toEqual({
      providerId: 'p1',
      model: 'm-a',
    })
  })

  it('null / 空串清除覆盖且不留空键；同值幂等不写盘', async () => {
    const { store, fs } = setup()
    await store.setModelOverride('s2', { providerId: 'p1', model: 'm-a' })
    const writes = fs.writeLog.length

    // 同值幂等：不写盘
    await store.setModelOverride('s2', { providerId: 'p1', model: 'm-a' })
    expect(fs.writeLog.length).toBe(writes)

    // 空串 / null 都按清除处理（删键，不留 `"llm": {...空}`）
    await store.setModelOverride('s2', null)
    expect('llm' in metaOf(fs, 's2')).toBe(false)
    expect(store.modelOverrideOf('s2')).toBeUndefined()

    // 双重清除幂等
    const afterClear = fs.writeLog.length
    await store.setModelOverride('s2', null)
    expect(fs.writeLog.length).toBe(afterClear)

    // providerId / model 任一为空 = 清除（不落半截条目）
    await store.setModelOverride('s2', { providerId: '', model: 'm-a' })
    expect('llm' in metaOf(fs, 's2')).toBe(false)
    await store.setModelOverride('s2', { providerId: 'p1', model: '  ' })
    expect('llm' in metaOf(fs, 's2')).toBe(false)
  })

  it('未覆盖会话 modelOverrideOf 返回 undefined，summaries 不含 llm 键（也不多写空 meta）', async () => {
    const { store, fs } = setup({
      [`${SESSION_DIR}\\s3.json`]: JSON.stringify({
        version: 3,
        sessionId: 's3',
        updatedAt: '2025-01-01T00:00:00.000Z',
        messages: [message('user', '你好')],
      }),
    })
    expect(store.modelOverrideOf('s3')).toBeUndefined()
    const summaries = await store.summaries()
    expect(summaries.find((item) => item.id === 's3')).not.toHaveProperty('llm')
    // JSONL 的 meta 是完整快照；无业务字段时为空对象，摘要投影仍不带 llm。
    expect(isEmptyRecord(readFile(fs, 's3')['meta'])).toBe(true)
  })

  it('老文件 / 畸形 llm 宽容读出：半截条目（缺 providerId / 非字符串）按未覆盖处理', async () => {
    const { store } = setup({
      [`${SESSION_DIR}\\s4.json`]: JSON.stringify({
        version: 3,
        sessionId: 's4',
        updatedAt: '2025-01-01T00:00:00.000Z',
        messages: [message('user', '你好')],
        meta: { llm: { providerId: 'p1' } },
      }),
      [`${SESSION_DIR}\\s5.json`]: JSON.stringify({
        version: 3,
        sessionId: 's5',
        updatedAt: '2025-01-01T00:00:00.000Z',
        messages: [message('user', '你好')],
        meta: { llm: 'not-an-object' },
      }),
      [`${SESSION_DIR}\\s6.json`]: JSON.stringify({
        version: 3,
        sessionId: 's6',
        updatedAt: '2025-01-01T00:00:00.000Z',
        messages: [message('user', '你好')],
        meta: { llm: { providerId: '  ', model: 'm-a' } },
      }),
    })
    expect(await store.summaries()).toBeDefined() // 装载三条
    expect(store.modelOverrideOf('s4')).toBeUndefined()
    expect(store.modelOverrideOf('s5')).toBeUndefined()
    expect(store.modelOverrideOf('s6')).toBeUndefined()
  })

  it('模型覆盖与既有 meta 字段共用同一份 meta：互不覆盖', async () => {
    const { store, fs } = setup()
    await store.setModelOverride('center-x', { providerId: 'p2', model: 'm-b' })
    await store.setPermissionMode('center-x', 'auto')
    await store.setProject('center-x', 'proj-2')

    const meta = metaOf(fs, 'center-x')
    expect(meta['llm']).toEqual({ providerId: 'p2', model: 'm-b' })
    expect(meta['permissionMode']).toBe('auto')
    expect(meta['projectId']).toBe('proj-2')

    // 改权限不动模型覆盖
    await store.setPermissionMode('center-x', 'readonly')
    expect(metaOf(fs, 'center-x')['llm']).toEqual({ providerId: 'p2', model: 'm-b' })
  })
})

describe('SessionStore · 提问留痕（StoredSession.asks，docs/12 §5）', () => {
  function record(requestId: string, createdAt = '2025-01-02T00:00:00.000Z') {
    return {
      requestId,
      question: `问题 ${requestId}`,
      multiSelect: false,
      answers: ['A'],
      outcome: 'answered' as const,
      createdAt,
      settledAt: createdAt,
    }
  }

  it('appendAskRecord 落盘可往返：重启后 rendererHistoryWithAsks 仍带 kind=ask 条目', async () => {
    const { store, fs } = setup()
    await store.append('center-a', { role: 'user', content: '你好' })
    await store.appendAskRecord('center-a', record('ask-1'))
    await store.flush()
    await new Promise((resolve) => setTimeout(resolve, 0))

    const persisted = readFile(fs, 'center-a') as unknown as {
      asks?: unknown[]
    }
    expect(persisted.asks).toHaveLength(1)

    const store2 = new SessionStore({
      dir: SESSION_DIR,
      fs: new TestFileSystem({ ...Object.fromEntries(fs.files) }),
      writeDebounceMs: 0,
    })
    const history = await store2.rendererHistoryWithAsks('center-a')
    expect(history).toHaveLength(2)
    expect(history[0]).toMatchObject({ kind: 'ask', content: '问题 ask-1' })
    expect(history[0]!.ask).toMatchObject({ outcome: 'answered', answers: ['A'] })
    expect(history[1]).toMatchObject({ role: 'user' })
  })

  it('同一 requestId 重复追加按覆盖（幂等）；有界环保留最近 50 条', async () => {
    const { store } = setup()
    await store.appendAskRecord('center-b', record('ask-1'))
    await store.appendAskRecord('center-b', { ...record('ask-1'), answers: ['B'] })
    await store.flush()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(await store.asksOf('center-b')).toHaveLength(1)
    expect((await store.asksOf('center-b'))[0]!.answers).toEqual(['B'])

    for (let index = 0; index < 60; index += 1) {
      await store.appendAskRecord('center-c', record(`ask-${index}`))
    }
    await store.flush()
    await new Promise((resolve) => setTimeout(resolve, 0))
    const kept = await store.asksOf('center-c')
    expect(kept).toHaveLength(50)
    expect(kept[0]!.requestId).toBe('ask-10')
  })

  it('畸形留痕按整条丢弃，且不影响消息读出（旁路字段不触发损坏备份）', async () => {
    const { store } = setup({
      [`${SESSION_DIR}\\center-d.json`]: JSON.stringify({
        version: 4,
        sessionId: 'center-d',
        updatedAt: '2025-01-01T00:00:00.000Z',
        messages: [message('user', '你好')],
        asks: [
          { requestId: 'ok', question: 'q', createdAt: 'x', settledAt: 'y', outcome: 'answered' },
          { requestId: 42, question: 'q' },
          'not-an-object',
        ],
      }),
    })
    expect(await store.asksOf('center-d')).toHaveLength(1)
    expect(await store.get('center-d')).toHaveLength(1)
    // 没有 meta / asks 之外的东西被顺手写回（只读不重写）
    expect(await store.summaries()).toHaveLength(1)
  })
})

describe('SessionStore · 会话级计划模式（/plan，docs/06 §29）', () => {
  const record = (id = 'call-1') => ({
    id,
    markdown: '# 实施计划\n\n1. 第一步',
    status: 'pending' as const,
    createdAt: '2025-01-01T00:00:00.000Z',
    updatedAt: '2025-01-01T00:00:00.000Z',
  })

  it('setPlan 落 meta.plan，planOf / planOfSync 都能读；同值幂等', async () => {
    const { store, fs } = setup()
    await store.setPlan('quick', { active: true, record: record() })
    expect(await store.planOf('quick')).toEqual({ active: true, record: record() })
    expect(store.planOfSync('quick')).toEqual({ active: true, record: record() })

    const persisted = readFile(fs, 'quick') as unknown as {
      meta?: { plan?: unknown }
    }
    expect(persisted.meta?.plan).toMatchObject({ active: true, record: { id: 'call-1' } })

    const writes = fs.writeLog.length
    await store.setPlan('quick', { active: true, record: record() })
    expect(fs.writeLog.length).toBe(writes)
  })

  it('空计划状态删键；未进入时同步 getter 返回 active:false', async () => {
    const { store, fs } = setup()
    expect(store.planOfSync('quick')).toEqual({ active: false })
    await store.setPlan('quick', { active: false })
    expect(await store.planOf('quick')).toEqual({ active: false })
    // 只有空 meta 时连文件都不会写（与 projectId 同款）
    expect(fs.writeLog).toHaveLength(0)
  })

  it('畸形 meta.plan 宽容归化：非对象 / 非法状态 / 缺字段都按未进入处理', async () => {
    const { store } = setup({
      [`${SESSION_DIR}\\quick.json`]: JSON.stringify({
        version: 7,
        sessionId: 'quick',
        updatedAt: '2025-01-01T00:00:00.000Z',
        messages: [message('user', '你好')],
        meta: {
          plan: {
            active: true,
            record: { id: 'x', markdown: '# p', status: 'bogus', createdAt: 'a', updatedAt: 'b' },
          },
        },
      }),
    })
    expect(await store.planOf('quick')).toEqual({ active: true })
    expect((await store.get('quick')).length).toBe(1)
  })

  it('跨实例重新读盘仍能恢复计划状态', async () => {
    const fs = new TestFileSystem()
    const first = new SessionStore({ dir: SESSION_DIR, fs, writeDebounceMs: 0 })
    await first.setPlan('quick', { active: true, record: record('call-9') })
    await first.flush()
    const second = new SessionStore({ dir: SESSION_DIR, fs, writeDebounceMs: 0 })
    expect(await second.planOf('quick')).toEqual({ active: true, record: record('call-9') })
  })
})

describe('SessionStore · 自动摘要持久化', () => {
  it('自动摘要与手动 compact 分离，重启后恢复；失败状态也可恢复', async () => {
    const fs = new TestFileSystem()
    const first = new SessionStore({ dir: SESSION_DIR, fs, writeDebounceMs: 0 })
    await first.append('quick', { role: 'user', content: '很早的消息' })
    await first.setAutoSummary('quick', {
      summary: '自动摘要',
      at: '2026-01-01T00:00:00.000Z',
      truncatedWithoutSummary: false,
    })
    await first.setCompact('quick', {
      summary: '手动摘要',
      at: '2026-01-02T00:00:00.000Z',
      upToMessageId: 'm1',
    })
    await first.flush()

    const second = new SessionStore({ dir: SESSION_DIR, fs, writeDebounceMs: 0 })
    expect(await second.autoSummaryOf('quick')).toEqual({
      summary: '自动摘要',
      at: '2026-01-01T00:00:00.000Z',
      truncatedWithoutSummary: false,
    })
    expect((await second.compactOf('quick'))?.summary).toBe('手动摘要')

    await second.setAutoSummary('quick', {
      at: '2026-01-03T00:00:00.000Z',
      truncatedWithoutSummary: true,
    })
    await second.flush()
    const third = new SessionStore({ dir: SESSION_DIR, fs, writeDebounceMs: 0 })
    expect(await third.autoSummaryOf('quick')).toEqual({
      at: '2026-01-03T00:00:00.000Z',
      truncatedWithoutSummary: true,
    })
  })
})

describe('SessionStore · JSONL v8 存储契约', () => {
  function linesOf(fs: TestFileSystem, id: string): Record<string, unknown>[] {
    return (fs.files.get(sessionFilePath(SESSION_DIR, id)) ?? '')
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
  }

  it('后续 append 只追加 message 行，不整文件序列化；工具状态经 meta 覆盖表往返', async () => {
    const { store, fs } = setup()
    const assistant = await store.append('stream', {
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'c1', name: 'read_file', arguments: '{}', state: 'running' }],
    })
    await store.flush()
    const atomicBefore = fs.writeLog.filter((path) => path.endsWith('.jsonl')).length
    const appendedBefore = fs.appendLog.length

    await store.append('stream', { role: 'tool', content: '结果', toolCallId: 'c1' })
    await store.updateToolCall(assistant.id, {
      id: 'c1',
      name: 'read_file',
      arguments: '{}',
      state: 'success',
      outputSummary: '完成',
    })
    await store.flush()

    expect(fs.writeLog.filter((path) => path.endsWith('.jsonl'))).toHaveLength(atomicBefore)
    expect(fs.appendLog.length).toBeGreaterThan(appendedBefore)
    const records = linesOf(fs, 'stream')
    expect(records.slice(4).map((record) => record['type'])).toEqual(['message', 'meta'])

    const reopened = new SessionStore({ dir: SESSION_DIR, fs, writeDebounceMs: 0 })
    const messages = await reopened.get('stream')
    expect(messages.map((item) => item.content)).toEqual(['', '结果'])
    expect(messages[0]?.toolCalls?.[0]?.state).toBe('success')
  })

  it('加载时丢弃末尾半行并保留此前全部消息', async () => {
    const { store, fs, logger } = setup()
    await store.append('half', { role: 'user', content: '第一条' })
    await store.flush()
    await store.append('half', { role: 'assistant', content: '完整第二条' })
    await store.flush()

    const path = sessionFilePath(SESSION_DIR, 'half')
    const raw = fs.files.get(path) ?? ''
    const messageLines = raw.split('\n').filter((line) => line.includes('"type":"message"'))
    const last = messageLines.at(-1) ?? ''
    fs.files.set(path, raw.slice(0, raw.lastIndexOf(last) + Math.floor(last.length / 2)))

    const reopened = new SessionStore({
      dir: SESSION_DIR,
      fs,
      logger,
      writeDebounceMs: 0,
    })
    expect((await reopened.get('half')).map((item) => item.content)).toEqual(['第一条'])
    expect(logger.entries.some((entry) => entry.includes('会话日志末行不完整'))).toBe(true)
    expect([...fs.files.keys()].some((name) => name.includes('.corrupt-'))).toBe(false)
  })

  it('超过行阈值后原子 compaction，只保留 header + 当前消息 + meta + compact', async () => {
    const fs = new TestFileSystem()
    const store = new SessionStore({
      dir: SESSION_DIR,
      fs,
      writeDebounceMs: 0,
      compactMaxLines: 4,
    })
    await store.append('compact-me', { role: 'user', content: '一' })
    await store.flush()
    await store.append('compact-me', { role: 'assistant', content: '二' })
    await store.flush()

    const records = linesOf(fs, 'compact-me')
    expect(records.map((record) => record['type'])).toEqual([
      'header',
      'message',
      'message',
      'meta',
      'compact',
    ])
    const reopened = new SessionStore({ dir: SESSION_DIR, fs, writeDebounceMs: 0 })
    expect((await reopened.get('compact-me')).map((item) => item.content)).toEqual(['一', '二'])
  })

  it('旧 v7 JSON 首次访问迁移为 v8，回读等价且原文件原位保留', async () => {
    const legacyText = JSON.stringify({
      version: 7,
      sessionId: 'legacy',
      updatedAt: '2025-01-01T00:00:00.000Z',
      messages: [message('user', '旧问题'), message('assistant', '旧回答')],
      meta: { archived: true },
    })
    const fs = new TestFileSystem({
      [legacySessionFilePath(SESSION_DIR, 'legacy')]: legacyText,
    })
    const store = new SessionStore({ dir: SESSION_DIR, fs, writeDebounceMs: 0 })

    expect((await store.get('legacy')).map((item) => item.content)).toEqual(['旧问题', '旧回答'])
    expect(fs.files.get(legacySessionFilePath(SESSION_DIR, 'legacy'))).toBe(legacyText)
    expect(linesOf(fs, 'legacy')[0]).toMatchObject({
      type: 'header',
      version: 8,
      sessionId: 'legacy',
    })
    expect(
      JSON.parse(fs.files.get(legacySessionFilePath(SESSION_DIR, 'legacy')) ?? '{}').version,
    ).toBe(7)
  })

  it('触达环形上限时保留最近消息、显式写 meta 与 warn，并紧凑掉被移出的正文', async () => {
    const { store, fs, logger } = setup()
    for (let index = 0; index < 8; index += 1) {
      await store.append('bounded', { role: 'user', content: `m${index}` })
    }
    await store.flush()

    expect((await store.get('bounded')).map((item) => item.content)).toEqual([
      'm3',
      'm4',
      'm5',
      'm6',
      'm7',
    ])
    const summary = (await store.summaries()).find((item) => item.id === 'bounded')
    expect(summary?.historyLimit).toMatchObject({ maxMessages: 5, droppedMessages: 3 })
    expect(logger.entries.some((entry) => entry.includes('达到消息上限'))).toBe(true)
    expect(linesOf(fs, 'bounded').filter((record) => record['type'] === 'message')).toHaveLength(5)

    const reopened = new SessionStore({ dir: SESSION_DIR, fs, writeDebounceMs: 0 })
    expect((await reopened.get('bounded')).map((item) => item.content)).toEqual([
      'm3',
      'm4',
      'm5',
      'm6',
      'm7',
    ])
  })

  it('并发 append 按调用顺序落盘，meta 在所有 await 返回后可立即由新实例读取', async () => {
    const { store, fs } = setup()
    await Promise.all(
      ['a', 'b', 'c', 'd', 'e'].map((content) =>
        store.append('concurrent', { role: 'user', content }),
      ),
    )
    await store.setProject('concurrent', 'project-1')
    await store.flush()

    const reopened = new SessionStore({ dir: SESSION_DIR, fs, writeDebounceMs: 0 })
    expect((await reopened.get('concurrent')).map((item) => item.content)).toEqual([
      'a',
      'b',
      'c',
      'd',
      'e',
    ])
    expect(await reopened.projectIdOf('concurrent')).toBe('project-1')
  })
})
