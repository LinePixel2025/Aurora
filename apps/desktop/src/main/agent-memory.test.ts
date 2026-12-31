import { memorySummarizer, SUMMARY_MARKER } from './memory-summary.js'

import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, expect, vi } from 'vitest'
import { type AgentJob, createDefaultSettings, createNoopLogger } from '@aurora/shared'
import type { AgentProviderFactory, StoredMessage } from '@aurora/agent-core'
import { AgentMemory, MEMORY_MARKER, searchHistory } from './agent-memory.js'
import { FileAwarenessService } from './file-awareness.js'

it('organizes successful local replies, isolates projects and preserves concurrent writes without expiry', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-memory-'))
  try {
    const lib = new AgentMemory(dir)
    const job = {
      status: 'done',
      sessionId: 'quick',
      origin: 'chat',
      text: 'token=secret',
    } as AgentJob
    const provider: AgentProviderFactory = {
      create: vi.fn(() => ({
        model: 'test',
        provider: {
          id: 'test',
          async *chat(req: { messages: readonly { content: string }[] }) {
            expect(req.messages[0]?.content).toContain(MEMORY_MARKER)
            expect(req.messages[0]?.content).not.toContain('secret')
            yield {
              type: 'text' as const,
              delta: JSON.stringify({
                global: '简洁',
                project: req.messages[0]?.content.includes('alpha') ? '甲项目用例' : '乙项目用例',
              }),
            }
            yield { type: 'done' as const, finishReason: 'stop' as const }
          },
        },
      })),
    }
    await lib.organize({ ...job, status: 'paused' }, 'answer', 'a', provider)
    await lib.organize({ ...job, origin: 'automation' }, 'answer', 'a', provider)
    expect(provider.create).not.toHaveBeenCalled()
    await Promise.all([
      lib.organize(job, 'alpha', 'a', provider),
      lib.organize(job, 'beta', 'b', provider),
    ])
    await lib.organize(job, 'alpha', undefined, provider)
    const reopened = new AgentMemory(dir)
    const rows = await reopened.list()
    expect(rows).toHaveLength(3)
    expect(await reopened.prompt('a')).toContain('甲项目用例')
    expect(await reopened.prompt('b')).not.toContain('甲项目用例')
    expect(await reopened.prompt()).toEqual('全局偏好\n- 简洁')
    await reopened.remove(rows.find((r) => r.projectId === 'a')!.id)
    expect(await reopened.prompt('a')).not.toContain('甲项目用例')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
it('filters other projects before scoring, deduplicates across allowed scopes and forgets deletions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-recall-'))
  try {
    const at = '2026-12-27T00:00:00Z'
    await writeFile(
      join(dir, 'agent-memory.json'),
      JSON.stringify([
        { id: 'global', text: '共同约定。', keywords: [], at },
        { id: 'own', projectId: 'project-a', text: '共同约定', keywords: [], at },
        { id: 'own-note', projectId: 'project-a', text: '保留本项目资料', keywords: [], at },
        ...Array.from({ length: 15 }, (_, index) => ({
          id: `other-${index}`,
          projectId: 'project-b',
          text: `FOREIGN_SENTINEL-${index}`,
          keywords: ['budget', 'receipt'],
          at,
        })),
      ]),
    )
    const library = new AgentMemory(dir)
    const initial = await library.recall('project-a', 'budget receipt')
    expect(initial).toMatchObject({ candidates: 3, selected: 2 })
    expect(initial.text).toContain('保留本项目资料')
    expect(initial.text).not.toContain('FOREIGN_SENTINEL')
    expect(initial.text.match(/共同约定/g)).toHaveLength(1)
    await library.remove('own-note')
    expect(library.isCurrent(initial.revision)).toBe(false)
    expect(await library.recall('project-a')).toMatchObject({
      candidates: 2,
      selected: 1,
      text: '当前项目\n- 共同约定',
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('searches only matching visible question and answer snippets, respecting project scope', async () => {
  const source = {
    summaries: async () =>
      [
        'current',
        'same',
        'other',
        'awareness-hidden',
        'auto-job',
        'center-user',
        'archived',
        'hidden',
      ].map((id) => ({
        id,
        title: id,
        updatedAt: '2026',
        messageCount: 2,
        archived: id === 'archived',
        centerVisible: id !== 'hidden',
        projectId: id === 'other' ? 'b' : 'a',
      })),
    projectIdOf: async () => 'a',
    get: async () =>
      [
        { role: 'tool', content: 'report tool' },
        { role: 'assistant', content: 'report token=secret', reasoning: 'secret' },
        { role: 'user', content: 'unrelated' },
      ] as StoredMessage[],
  }
  const hits = await searchHistory(source, 'Report', 'current')
  expect(hits.map((h) => h.title)).toEqual(['same'])
  expect(JSON.stringify(hits)).not.toContain('secret')
  expect(await searchHistory(source, 'report')).toHaveLength(3)
  expect(await searchHistory(source, '')).toEqual([])
})
it('shares the note library, reloads yesterday’s activity and excludes expired memories', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'behavior-memory-'))
  const settings = createDefaultSettings()
  settings.fileAwareness.defaultMemoryTtlDays = 2
  let now = new Date('2026-12-22T00:00:00Z')
  const create = () =>
    new FileAwarenessService({
      userData: dir,
      settings: () => settings,
      logger: createNoopLogger(),
      extract: vi.fn(),
      analyze: vi.fn(),
      providerReady: () => false,
      canNotify: () => false,
      now: () => now,
    })
  let service = create()
  try {
    await service.init()
    const note = { title: '周报.docx', summary: '正在整理进度表' }
    const signal = new AbortController().signal
    expect(await service.rememberActivity(note, signal)).toBe(true)
    expect(await service.rememberActivity(note, signal)).toBe(false)
    service.rememberHint('核对周报')
    await service.close()
    now = new Date('2026-12-23T00:00:00Z')
    service = create()
    await service.init()
    expect(service.pastSuggestions('周报')).toHaveLength(1)
    expect(service.searchActivityMemory('进度表')).toHaveLength(1)
    expect(service.agentNotes()).toHaveLength(0)
    const row = service.notes()[0]!
    expect(row.ext).toBe('activity')
    expect(await service.readNote(row.id)).toMatchObject({ title: note.title })
    now = new Date('2026-12-25T00:00:00Z')
    expect(service.searchActivityMemory('')).toHaveLength(0)
    expect(service.notes()[0]?.expired).toBe(true)
    service.setNoteExpiry(row.id, { mode: 'never' })
    expect(service.searchActivityMemory('周报')).toHaveLength(1)
    await service.resetAll()
    expect(service.notes()).toHaveLength(0)
    expect(service.pastSuggestions('')).toHaveLength(0)
  } finally {
    await service.close()
    await rm(dir, { recursive: true, force: true })
  }
})

function mockModel(reply: (texts: string[], model: string) => unknown): AgentProviderFactory {
  return {
    create: vi.fn((options?: { sessionId?: string; allowFallback?: boolean }) => {
      expect(options?.allowFallback).toBe(false)
      const model = options?.sessionId === 'awareness-maintenance' ? 'background' : 'main'
      return {
        model,
        provider: {
          id: model,
          async *chat(req: { model: string; messages: readonly { content: string }[] }) {
            expect(req.model).toBe(model)
            const content = req.messages[0]!.content
            expect(content.startsWith(SUMMARY_MARKER)).toBe(true)
            const texts = JSON.parse(content.split('\n').at(-1)!).map(
              (row: { text: string }) => row.text,
            )
            yield { type: 'text' as const, delta: JSON.stringify(reply(texts, model)) }
            yield { type: 'done' as const, finishReason: 'stop' as const }
          },
        },
      }
    }),
  }
}
function singles(texts: string[]) {
  return texts.map((summary, i) => ({ items: [i], summary, keywords: ['索引'] }))
}
it('consolidates duplicates only within scope and retrieves older related entries', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-consolidate-'))
  try {
    const store = new AgentMemory(dir)
    const rows = [
      ...Array.from({ length: 14 }, (_, i) => ({
        id: String(i),
        text: '例行记录 ' + i,
        at: '2026-12-22',
      })),
      { id: 'latest', text: '核对季度预算。', at: '2026-12-03' },
      { id: 'old', text: '预算需复核', at: '2026-12-01' },
      { id: 'other', text: '核对季度预算', at: '2026-12-01', projectId: 'work' },
      { id: 'school', text: '独立规则', at: '2026-12-01', projectId: 'school' },
    ]
    await writeFile(join(dir, 'agent-memory.json'), JSON.stringify(rows))
    const calls: string[][] = []
    const provider = mockModel((texts, model) => {
      expect(model).toBe('main')
      calls.push(texts)
      if (texts.length === 1) return { groups: singles(texts) }
      return {
        groups: [
          ...singles(texts.slice(0, 14)),
          { items: [15, 14], summary: '每季度复核预算', keywords: ['财务'] },
        ],
      }
    })
    const signal = new AbortController().signal
    await store.consolidate(
      memorySummarizer(provider, signal, () => {
        throw Error('unexpected')
      }),
      signal,
    )
    expect(calls).toEqual([rows.slice(0, 16).map((r) => r.text), ['核对季度预算'], ['独立规则']])
    expect(await store.list()).toHaveLength(17)
    expect((await store.list()).some((row) => row.id === 'other')).toBe(true)
    expect(await store.prompt(undefined, '财务')).toContain('每季度复核预算')
    await store.edit('latest', '维护项目清单')
    await expect(store.edit('latest', 'password=secret')).rejects.toThrow()
    expect((await store.list())[0]?.text).toBe('维护项目清单')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('indexes only today, persists file-name relevance and never renews expiry', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'today-index-'))
  const settings = createDefaultSettings()
  let now = new Date(2026, 11, 22, 23, 59)
  const create = () =>
    new FileAwarenessService({
      userData: dir,
      settings: () => settings,
      logger: createNoopLogger(),
      extract: vi.fn(),
      analyze: vi.fn(),
      providerReady: () => false,
      canNotify: () => false,
      now: () => now,
    })
  let service = create()
  const signal = new AbortController().signal
  try {
    await service.init()
    await service.rememberActivity({ title: '昨日项目', summary: '旧版培训课件' }, signal)
    now = new Date(2026, 11, 23, 8)
    await service.rememberActivity({ title: '季度预算.docx', summary: '季度预算明细' }, signal)
    const first = service.notes()[0]!
    for (let i = 0; i < 9; i++) {
      now = new Date(now.getTime() + 60000)
      await service.rememberActivity({ title: '其他记录', summary: '无关资料' + i }, signal)
    }
    expect(
      service.searchActivityMemory('', '季度预算.xlsx').some((n) => n.title === first.title),
    ).toBe(false)
    const provider = mockModel((texts, model) => {
      expect(model).toBe('background')
      expect(texts).toHaveLength(10)
      expect(texts.join('')).not.toContain('培训')
      return {
        groups: [
          { items: [0, 1], summary: '核对本季开支', keywords: ['财务'] },
          ...singles(texts).slice(2),
        ],
      }
    })
    const summarize = memorySummarizer(provider, signal, () => undefined)
    expect(await service.indexBackground(false, summarize, signal, 'today')).toBeUndefined()
    expect(await service.indexBackground(true, summarize, signal, 'today')).toEqual({
      notes: 10,
      groups: 9,
    })
    expect(provider.create).toHaveBeenCalledTimes(1)
    await service.close()
    service = create()
    await service.init()
    const state = JSON.parse(await readFile(join(dir, 'file-awareness', 'state.json'), 'utf8'))
    expect(
      Object.values(state.notes).filter((n) => (n as { keywords?: string[] }).keywords),
    ).toHaveLength(10)
    const all = memorySummarizer(
      mockModel((texts, model) => {
        expect(model).toBe('background')
        if (texts.length === 1) {
          expect(texts[0]).toContain('培训')
          return { groups: [{ items: [0], summary: '归档教学资料', keywords: ['讲义'] }] }
        }
        expect(texts).toHaveLength(10)
        return { groups: singles(texts) }
      }),
      signal,
      () => undefined,
    )
    expect(await service.indexBackground(true, all, signal, 'all')).toEqual({
      notes: 11,
      groups: 11,
    })
    expect(service.searchActivityMemory('讲义')[0]?.summary).toBe('归档教学资料')
    await service.indexBackground(true, summarize, signal, 'today')
    expect(service.searchActivityMemory('讲义')[0]?.summary).toBe('归档教学资料')
    now = new Date(2026, 11, 24, 8)
    expect(service.searchActivityMemory('财务').map((n) => n.summary)).toEqual(['核对本季开支'])
    expect(service.searchActivityMemory('', '季度预算.xlsx')[0]?.title).toBe(first.title)
    expect(service.notes().find((n) => n.id === first.id)?.updatedAt).toBe(first.updatedAt)
    service.setNoteExpiry(first.id, { mode: 'at', at: now.toISOString(), preset: 'manual' })
    expect(service.searchActivityMemory('季度预算')).toEqual([])
    expect(service.searchActivityMemory('财务')).toEqual([])
    expect(service.searchActivityMemory('无关资料0')[0]?.summary).toBe('无关资料0')
  } finally {
    await service.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('rejects missing, repeated, foreign or sensitive model output and never falls back', async () => {
  const signal = new AbortController().signal
  for (const items of [[0], [0, 0], [0, 2], [1, -1], [0, 1]]) {
    const provider = mockModel(() => ({
      groups: [{ items, summary: items[1] === 1 ? 'token=secret' : '摘要', keywords: ['索引'] }],
    }))
    await expect(
      memorySummarizer(provider, signal, () => undefined)(['a', 'b'], 'global'),
    ).rejects.toThrow()
  }
  const unavailable = mockModel(() => null)
  await expect(
    memorySummarizer(unavailable, signal, () => '未选模型')(['内容'], 'background'),
  ).rejects.toThrow()
  expect(unavailable.create).not.toHaveBeenCalled()
})

it('keeps all scopes intact on partial failure or edits made during a request', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-atomic-'))
  try {
    const store = new AgentMemory(dir)
    const rows = [
      { id: 'a', text: '原始内容', at: '2026-12-01' },
      { id: 'b', projectId: 'b', text: '项目内容', at: '2026-12-01' },
    ]
    await writeFile(join(dir, 'agent-memory.json'), JSON.stringify(rows))
    const signal = new AbortController().signal
    const provider = mockModel((texts) => ({
      groups: texts[0] === '项目内容' ? [] : singles(['新摘要']),
    }))
    await expect(
      store.consolidate(
        memorySummarizer(provider, signal, () => undefined),
        signal,
      ),
    ).rejects.toThrow()
    expect(await store.list()).toEqual(rows)
    await expect(
      store.consolidate(async (_texts, scope) => {
        if (scope === 'global') await store.edit('a', '手工更新')
        return singles(['新摘要'])
      }, signal),
    ).rejects.toThrow()
    expect((await store.list()).map((n) => n.text)).toEqual(['手工更新', '项目内容'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('batches nonadjacent related sources together and maps local IDs to their originals', async () => {
  const texts = ['预算 申请', ...Array.from({ length: 16 }, (_, i) => 'misc' + i), '预算 计划']
  const provider = mockModel((batch) => {
    const i = batch.indexOf('预算 申请')
    if (i < 0) return { groups: singles(batch) }
    const j = batch.indexOf('预算 计划')
    expect(j).toBeGreaterThanOrEqual(0)
    return {
      groups: [
        { items: [i, j], summary: '整理预算', keywords: ['财务'] },
        ...singles(batch).filter((_, k) => k !== i && k !== j),
      ],
    }
  })
  const summaries = await memorySummarizer(
    provider,
    new AbortController().signal,
    () => undefined,
  )(texts, 'project')
  expect(provider.create).toHaveBeenCalledTimes(2)
  expect(summaries.find((g) => g.summary === '整理预算')?.items).toEqual([0, 17])
  expect(summaries.flatMap((g) => g.items).sort((a, b) => a - b)).toEqual(texts.map((_, i) => i))
})
