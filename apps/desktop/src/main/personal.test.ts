import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, expect, vi, afterEach } from 'vitest'
import type { AgentJob } from '@aurora/shared'
import {
  ACTIVITY_MARKER,
  unfinishedWork,
  parseDecision,
  type ActivityAgent,
} from './activity-agent.js'
import { ActivityWindow, describeActivity, PersonalContext } from './personal.js'
import { ForegroundSampler } from './perception.js'
it('keeps application names and Office basenames only', () => {
  expect(describeActivity('msedge.exe', 'private.pptx - Edge', 0)).toEqual({ app: 'msedge', at: 0 })
  expect(describeActivity('POWERPNT', 'C:\\Work\\总结.pptx - PowerPoint', 0)?.file).toBe(
    '总结.pptx',
  )
  expect(describeActivity('Aurora', 'x', 0)).toBeUndefined()
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})
it('counts actual application changes, defers while busy and cools only delivery', () => {
  const w = new ActivityWindow()
  const sample = (app: string, t: number, ready = true, file?: string) =>
    w.observe({ app, at: t, ...(file ? { file } : {}) }, t, ready)
  expect(sample('word', 0)).toBeUndefined()
  expect(sample('word', 100, true, 'y.docx')).toBeUndefined()
  for (const [i, app] of ['code', 'word', 'excel', 'word'].entries())
    expect(sample(app, 200 + i)).toBeUndefined()
  expect(sample('ppt', 300, false)).toBeUndefined()
  const first = sample('ppt', 400)!
  expect(first.app).toBe('ppt')
  expect(w.accept(first, 'test', 400)).toBe(true)
  for (let i = 0; i < 4; i++) sample(String(i), 500 + i)
  const next = sample('other', 700)!
  expect(next.app).toBe('other')
  expect(w.accept(next, 'different', 700)).toBe(false)
  expect(w.recent(4000000)).toEqual([])
  for (let i = 0; i < 80; i++) sample(String(i), i)
  expect(w.recent(90)).toHaveLength(60)
})
function testAgent(response = '{"suggestion":null,"reason":"no evidence"}'): ActivityAgent {
  return {
    modelError: () => undefined,
    model: () => 'test',
    work: async () => [
      {
        title: 'unfinished project',
        updatedAt: '2026-12-12',
        paused: true,
        todos: [{ task: 'check chart', status: 'pending' }],
      },
    ],
    provider: {
      create: () => ({
        model: 'test',
        provider: {
          id: 'test',
          async *chat() {
            yield { type: 'text' as const, delta: response }
            yield { type: 'done' as const, finishReason: 'stop' as const }
          },
        },
      }),
    },
  }
}
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'aurora-memory-'))
  const newContext = () => new PersonalContext(dir, vi.fn(), () => true, testAgent())
  return { dir, newContext, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}
it('ignores late results after disabling', async () => {
  const { newContext, cleanup } = setup()
  const ctx = newContext()
  try {
    vi.spyOn(ForegroundSampler.prototype, 'sample').mockResolvedValueOnce({
      app: 'Powerpnt',
      title: 'x.pptx',
    })
    ctx.enable(true)
    ctx.enable(false)
    vi.restoreAllMocks()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(ctx.snapshot()).toMatchObject({
      enabled: false,
      entries: [],
      reviews: [],
      unavailable: false,
    })
  } finally {
    cleanup()
  }
})
it('persists Markdown, reads edits each turn and excludes background sessions', () => {
  const { dir, newContext, cleanup } = setup()
  try {
    const memory = { markdown: '# Notes\n- 中文', enabled: true }
    const chat = { origin: 'chat', sessionId: 'quick' }
    const ctx = newContext()
    expect(ctx.prompt(chat)).toBeUndefined()
    ctx.saveMemory(memory)
    const path = join(dir, 'MEMORY.md')
    expect(readFileSync(path, 'utf8')).toEqual(memory.markdown)
    expect(newContext().prompt(chat)).toBe(memory.markdown)
    for (const origin of ['automation', 'file-awareness', 'center'])
      expect(ctx.prompt({ ...chat, origin })).toBeUndefined()
    for (const sessionId of ['auto-a', 'awareness-b'])
      expect(ctx.prompt({ ...chat, sessionId })).toBeUndefined()
    writeFileSync(path, 'updated')
    expect(ctx.prompt(chat)).toBe('updated')
    expect(() => ctx.saveMemory({ ...memory, markdown: 'x'.repeat(8001) })).toThrow()
    ctx.saveMemory({ ...memory, enabled: false })
    expect(newContext().prompt(chat)).toBeUndefined()
    expect(ctx.saveMemory({ enabled: true, markdown: '  ' }).markdown).toBe('')
  } finally {
    cleanup()
  }
})

it('sends only unfinished local work, without raw job text or closed tasks', async () => {
  const job = { origin: 'chat', status: 'paused', text: 'secret chat' } as AgentJob
  const result = await unfinishedWork({
    summaries: async () =>
      ['local', 'paused', 'closed', 'archived', 'auto-1', 'awareness-a', 'center-c'].map((id) => ({
        id,
        title: id,
        updatedAt: '2026-11-01',
        messageCount: 1,
        archived: id === 'archived',
      })),
    jobs: { list: async (query) => (query?.sessionId === 'paused' ? [job] : []) },
    todos: {
      read: async (id) => [
        {
          id: 't',
          content: 'todo',
          status: id === 'closed' || id === 'paused' ? 'completed' : 'in_progress',
        },
      ],
    },
  })
  expect(result.map((s) => s.title)).toEqual(['local', 'paused'])
  expect(result[1]?.paused).toBe(true)
  expect(JSON.stringify(result)).not.toContain('secret chat')
  expect(JSON.stringify(result)).not.toContain('completed')
})
it('rejects invalid or unsafe response shapes', () => {
  for (const response of [
    'bad',
    '{}',
    '{"reason":"ok","suggestion":true}',
    JSON.stringify({ reason: 'ok', suggestion: 'a'.repeat(81) }),
  ])
    expect(() => parseDecision(response)).toThrow()
})
it.each([
  ['different-editor', '{"suggestion":"要核对图表吗？","reason":"有待办"}', 'shown'],
  ['POWERPNT', '{"suggestion":null,"reason":"没有足够依据"}', 'silent'],
  ['chrome', 'invalid', 'error'],
])('lets the agent decide for %s', async (app, response, outcome) => {
  vi.useFakeTimers()
  const { dir, cleanup } = setup()
  const notify = vi.fn()
  const agent = testAgent(response)
  writeFileSync(
    join(dir, 'personal.json'),
    JSON.stringify({ agentMemory: true, organizedAt: Date.now() }),
  )
  const create = vi.spyOn(agent.provider, 'create')
  const ctx = new PersonalContext(dir, notify, () => true, agent)
  const sampler = vi.spyOn(ForegroundSampler.prototype, 'sample')
  sampler
    .mockResolvedValueOnce({ app: 'code', title: 'chart.ts - Code' })
    .mockResolvedValue({ app, title: 'do not send this title' })
  try {
    writeFileSync(
      join(dir, 'agent-memory.json'),
      JSON.stringify([{ id: 'test', text: 'unshared-auto-memory', at: '2026-12-01' }]),
    )
    agent.memories = () => [{ summary: 'file-note-summary' }]
    ctx.saveMemory({ enabled: true, markdown: '# Manual preference' })
    ctx.configure({ switchThreshold: 1 })
    ctx.enable(true)
    await vi.advanceTimersByTimeAsync(30000)
    const record = ctx.snapshot().reviews[0]!
    expect(record.outcome).toBe(outcome)
    expect(record.request).toContain(ACTIVITY_MARKER)
    expect(record.request).toContain('chart.ts')
    expect(record.request).toContain('check chart')
    expect(record.request).toContain('# Manual preference')
    expect(record.request).toContain('file-note-summary')
    expect(record.request).not.toContain('unshared-auto-memory')
    expect(record.request).not.toContain('do not send this title')
    expect(create).toHaveBeenCalledWith({ sessionId: 'awareness-activity', allowFallback: false })
    if (outcome === 'shown') expect(notify).toHaveBeenCalledWith('要核对图表吗？')
    else expect(notify).not.toHaveBeenCalled()
    expect(ctx.clear().reviews).toEqual([])
  } finally {
    ctx.sync(true)
    cleanup()
  }
})
it('does not inherit local-only consent or send disabled memories', async () => {
  vi.useFakeTimers()
  const { dir, newContext, cleanup } = setup()
  writeFileSync(join(dir, 'personal.json'), JSON.stringify({ activity: true }))
  const ctx = newContext()
  try {
    expect(ctx.snapshot().enabled).toBe(false)
    ctx.saveMemory({ enabled: false, markdown: 'private' })
    vi.spyOn(ForegroundSampler.prototype, 'sample')
      .mockResolvedValueOnce({ app: 'word', title: '' })
      .mockResolvedValue({
        app: 'test',
        title: 'window',
      })
    ctx.configure({ switchThreshold: 1 })
    ctx.enable(true)
    await vi.advanceTimersByTimeAsync(15000)
    expect(ctx.snapshot().reviews[0]!.request).not.toContain('private')
  } finally {
    ctx.sync(true)
    cleanup()
  }
})

it('drops a delayed recommendation when the user has switched applications', async () => {
  vi.useFakeTimers()
  const { dir, cleanup } = setup()
  const agent = testAgent()
  const notify = vi.fn()
  agent.provider.create = () => ({
    model: 'test',
    provider: {
      id: 'test',
      async *chat() {
        await new Promise((resolve) => setTimeout(resolve, 17000))
        yield {
          type: 'text',
          delta:
            '{"suggestion":"late","reason":"old","memory":{"title":"prior","summary":"opened report"}}',
        }
        yield { type: 'done', finishReason: 'stop' }
      },
    },
  })
  const ctx = new PersonalContext(dir, notify, () => true, agent)
  agent.remember = vi.fn(async () => true)
  const sampler = vi
    .spyOn(ForegroundSampler.prototype, 'sample')
    .mockResolvedValueOnce({ app: 'start', title: '' })
    .mockResolvedValue({ app: 'one', title: '' })
  try {
    ctx.configure({ switchThreshold: 1 })
    ctx.enable(true)
    await vi.advanceTimersByTimeAsync(15000)
    expect(ctx.snapshot().reviewing).toBe(true)
    sampler.mockResolvedValue({ app: 'two', title: '' })
    await vi.advanceTimersByTimeAsync(17000)
    expect(ctx.snapshot().reviews[0]?.outcome).toBe('discarded')
    expect(agent.remember).toHaveBeenCalledOnce()
    expect(notify).not.toHaveBeenCalled()
  } finally {
    ctx.sync(true)
    cleanup()
  }
})
it('does not start monitoring without a usable selected model', () => {
  const { dir, cleanup } = setup()
  const agent = testAgent()
  agent.modelError = () => 'Unavailable'
  const ctx = new PersonalContext(dir, vi.fn(), () => true, agent)
  try {
    expect(() => ctx.enable(true)).toThrow('Unavailable')
    expect(ctx.snapshot().enabled).toBe(false)
  } finally {
    cleanup()
  }
})

it.each([true, false])(
  'bounds lookups, gates screen and history and records silent memories (authorized=%s)',
  async (allowed) => {
    vi.useFakeTimers()
    const { dir, cleanup } = setup()
    const agent = testAgent()
    let round = 0
    agent.history = vi.fn(async () => ['conversation hit'])
    agent.memories = vi.fn(() => ['昨天打开周报.docx'])
    agent.suggestions = vi.fn(() => ['核对进度'])
    agent.visionReady = () => true
    agent.screenshot = vi.fn(async () => ({
      mimeType: 'image/jpeg',
      dataBase64: 'sensitive-pixels',
    }))
    agent.remember = vi.fn(async () => true)
    const requests: unknown[] = []
    agent.provider.create = () => ({
      model: 'test',
      provider: {
        id: 'test',
        async *chat(req) {
          requests.push(req)
          const result =
            round++ === 0
              ? {
                  lookups: ['history', 'memory', 'suggestions', 'screenshot'].map((tool) => ({
                    tool,
                    query: '周报',
                  })),
                }
              : {
                  suggestion: null,
                  reason: '无需打扰',
                  memory: { title: '周报', summary: '查看周报进度' },
                }
          yield { type: 'text', delta: JSON.stringify(result) }
          yield { type: 'done', finishReason: 'stop' }
        },
      },
    })
    const ctx = new PersonalContext(dir, vi.fn(), () => true, agent)
    try {
      expect(() => ctx.configure({ switchThreshold: 0 })).toThrow()
      ctx.configure({ switchThreshold: 1, allowHistory: allowed, allowScreenshot: allowed })
      vi.spyOn(ForegroundSampler.prototype, 'sample')
        .mockResolvedValueOnce({ app: 'word', title: '' })
        .mockResolvedValue({ app: 'excel', title: '周报.xlsx' })
      ctx.enable(true)
      await vi.advanceTimersByTimeAsync(2500)
      expect(round).toBe(2)
      expect(agent.history).toHaveBeenCalledTimes(allowed ? 1 : 0)
      expect(agent.screenshot).toHaveBeenCalledTimes(allowed ? 1 : 0)
      expect(agent.memories).toHaveBeenCalledWith('周报')
      expect(agent.suggestions).toHaveBeenCalledWith('周报')
      expect(JSON.stringify(requests[1]).includes('sensitive-pixels')).toBe(allowed)
      expect(agent.remember).toHaveBeenCalledOnce()
      expect(ctx.snapshot().reviews[0]).toMatchObject({ outcome: 'silent', memory: '周报' })
      expect(JSON.stringify(ctx.snapshot())).not.toContain('sensitive-pixels')
    } finally {
      ctx.sync(true)
      cleanup()
    }
  },
)

it('runs independent schedules, resumes overdue work once and persists the intervals', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-01T08:00:00Z'))
  const { dir, cleanup } = setup()
  const agent = testAgent()
  const index = vi.fn(async (include: boolean) => (include ? { notes: 1, groups: 1 } : undefined))
  agent.indexBackground = index
  vi.spyOn(ForegroundSampler.prototype, 'sample').mockResolvedValue({ app: 'word', title: '' })
  const create = () => new PersonalContext(dir, vi.fn(), () => true, agent)
  let ctx = create()
  try {
    expect(ctx.snapshot().indexMinutes).toBe(30)
    expect((await ctx.agentMemory()).organizeDays).toBe(15)
    expect(() => ctx.configure({ indexMinutes: 0 })).toThrow()
    await expect(ctx.agentMemory({ organizeDays: 366 })).rejects.toThrow()
    ctx.enable(true)
    await vi.advanceTimersByTimeAsync(0)
    const first = Date.now()
    await ctx.agentMemory({ enabled: true })
    await vi.waitFor(async () => expect((await ctx.agentMemory()).organizedAt).toBe(first), {
      interval: 0,
    })
    expect(index).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(29 * 60000)
    expect(index).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(60000)
    expect(index).toHaveBeenCalledTimes(2)
    ctx.configure({ indexMinutes: 2 })
    await vi.advanceTimersByTimeAsync(120000)
    expect(index).toHaveBeenCalledTimes(3)
    await ctx.agentMemory({ organizeDays: 1 })
    ctx.sync(true)
    vi.setSystemTime(first + 2 * 86400000)
    ctx = create()
    ctx.sync(false)
    const resumedAt = Date.now()
    await vi.waitFor(async () => expect((await ctx.agentMemory()).organizedAt).toBe(resumedAt), {
      interval: 0,
    })
    const after = await ctx.agentMemory()
    expect(after.organizeDays).toBe(1)
    expect(after.organizedAt).toBe(Date.now())
    expect(ctx.snapshot().indexMinutes).toBe(2)
    expect(index).toHaveBeenCalledTimes(4)
    ctx.sync(false)
    expect(index).toHaveBeenCalledTimes(4)
    await ctx.agentMemory({ enabled: false })
    vi.setSystemTime(first + 4 * 86400000)
    ctx.sync(false)
    expect((await ctx.agentMemory()).organizedAt).toBe(after.organizedAt)
  } finally {
    ctx.sync(true)
    cleanup()
  }
})

it('uses the current main model per scope and the dedicated background model at each due time', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
  const start = new Date('2026-12-01T08:00:00Z').getTime()
  vi.setSystemTime(start)
  const { dir, cleanup } = setup()
  const agent = testAgent()
  const calls: string[] = []
  let active = 'main-a'
  agent.maintenanceProvider = {
    create(options) {
      const model = options?.sessionId === 'awareness-maintenance' ? 'background' : active
      return {
        model,
        provider: {
          id: model,
          async *chat(req) {
            calls.push(req.model)
            yield {
              type: 'text',
              delta: JSON.stringify({
                groups: [{ items: [0], summary: req.model + ' 摘要', keywords: ['语义'] }],
              }),
            }
            yield { type: 'done', finishReason: 'stop' }
          },
        },
      }
    },
  }
  agent.indexBackground = async (_include, summarize) => {
    const [group] = await summarize(['后台线索'], 'background')
    return group?.summary === 'background 摘要' ? { notes: 1, groups: 1 } : undefined
  }
  writeFileSync(
    join(dir, 'personal.json'),
    JSON.stringify({ agentMemory: true, organizedAt: start, indexedAt: start }),
  )
  writeFileSync(
    join(dir, 'agent-memory.json'),
    JSON.stringify([
      { id: 'global', text: '全局偏好', at: '2026-12-01' },
      { id: 'project', projectId: 'a', text: '项目约定', at: '2026-12-01' },
    ]),
  )
  const ctx = new PersonalContext(dir, vi.fn(), () => true, agent)
  try {
    ctx.sync(false)
    expect(calls).toEqual([])
    vi.setSystemTime(start + 30 * 60000)
    await vi.advanceTimersByTimeAsync(60000)
    expect(calls).toEqual(['background'])
    for (const [day, model] of [
      [15, 'main-a'],
      [30, 'main-b'],
    ] as const) {
      active = model
      const dueAt = start + day * 86400000 + day * 60000
      vi.setSystemTime(dueAt)
      await vi.advanceTimersByTimeAsync(60000)
      await vi.waitFor(async () => {
        const result = await ctx.agentMemory()
        expect(result.organizedAt).toBeGreaterThanOrEqual(dueAt)
        expect(result.organizedAt).toBeLessThanOrEqual(dueAt + 60000)
        expect(result.entries.map((row) => row.text)).toEqual([model + ' 摘要', model + ' 摘要'])
        expect(ctx.snapshot().indexedAt).toBe(result.organizedAt)
      })
    }
    expect(calls).toEqual([
      'background',
      'background',
      'main-a',
      'main-a',
      'background',
      'main-b',
      'main-b',
    ])
  } finally {
    ctx.sync(true)
    cleanup()
  }
})

it('runs one full background organization, blocks concurrent attempts and keeps its own cadence', async () => {
  vi.useFakeTimers()
  const { dir, cleanup } = setup()
  const agent = testAgent()
  const scopes: string[] = []
  agent.indexBackground = async (_include, _summarize, _signal, scope) => {
    scopes.push(scope)
    return { notes: 3, groups: 2 }
  }
  const ctx = new PersonalContext(dir, vi.fn(), () => true, agent)
  try {
    const first = ctx.organizeBackground()
    await expect(ctx.organizeBackground()).rejects.toThrow('正在整理')
    expect(await first).toEqual({ notes: 3, groups: 2 })
    const indexed = ctx.snapshot().indexedAt
    expect(indexed).toBe(Date.now())
    ctx.sync(false)
    await vi.advanceTimersByTimeAsync(29 * 60000)
    expect(scopes).toEqual(['all'])
    await vi.advanceTimersByTimeAsync(60000)
    expect(scopes).toEqual(['all', 'today'])
    agent.modelError = () => '未设置后台模型'
    await expect(ctx.organizeBackground()).rejects.toThrow('未设置后台模型')
    ctx.sync(true)
    await expect(ctx.organizeBackground()).rejects.toThrow('暂停')
    expect(scopes).toEqual(['all', 'today'])
  } finally {
    ctx.sync(true)
    cleanup()
  }
})
