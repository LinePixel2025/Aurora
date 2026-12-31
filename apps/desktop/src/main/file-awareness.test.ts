import { promises as fs } from 'node:fs'
import { basename, join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { createDefaultSettings, createNoopLogger } from '@aurora/shared'
import {
  FileAwarenessService,
  type AwarenessAnalyzeRequest,
  type AwarenessWatcherLike,
} from './file-awareness.js'

class FakeWatcher implements AwarenessWatcherLike {
  readonly listeners = new Map<string, Array<(value: never) => void>>()
  closed = false

  on(event: 'add' | 'change' | 'unlink' | 'error', listener: (value: never) => void): unknown {
    const list = this.listeners.get(event) ?? []
    list.push(listener)
    this.listeners.set(event, list)
    return this
  }

  emit(event: 'add' | 'change' | 'unlink' | 'error', value: string | Error): void {
    for (const listener of this.listeners.get(event) ?? []) listener(value as never)
  }

  async close(): Promise<void> {
    this.closed = true
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  if (!predicate()) throw new Error('等待条件超时')
}

function createGate(): { promise: Promise<void>; open: () => void } {
  let open!: () => void
  const promise = new Promise<void>((resolve) => {
    open = resolve
  })
  return { promise, open }
}

describe('FileAwarenessService', () => {
  it('首次扫描文档、后台分析、生成受保护的 Markdown 并发出建议', async () => {
    const root = join(tmpdir(), `aurora-awareness-${randomUUID()}`)
    const watched = join(root, 'docs')
    const knowledge = join(root, 'notes')
    const userData = join(root, 'userData')
    await fs.mkdir(watched, { recursive: true })
    const source = join(watched, '高数第三章.docx')
    await fs.writeFile(source, 'fake docx bytes')
    await fs.writeFile(join(watched, '~$高数第三章.docx'), 'office lock')

    const settings = createDefaultSettings()
    settings.fileAwareness = {
      enabled: true,
      contentConsentAccepted: true,
      watchedDirs: [watched],
      knowledgeDir: knowledge,
      includeRecent: false,
      suggestionsEnabled: true,
      dailyAnalysisLimit: 20,
      maxFileMb: 100,
      defaultMemoryTtlDays: 0,
      backgroundModel: { providerId: '', model: '' },
    }
    const watcher = new FakeWatcher()
    const suggestions: string[] = []
    const service = new FileAwarenessService({
      userData,
      settings: () => settings,
      logger: createNoopLogger(),
      createWatcher: () => watcher,
      tickMs: 20,
      extract: async () => ({
        kind: 'document',
        evidence: '文件名：高数第三章.docx\n正文：一元二次方程',
        evidenceChars: 20,
        warnings: [],
        degraded: false,
        sourceHash: 'hash-v1',
      }),
      analyze: async () => {
        return {
          text: JSON.stringify({
            title: '高数第三章',
            summary: '一元二次方程复习资料。',
            topics: ['一元二次方程'],
            keyPoints: ['求根公式'],
            relationships: [],
            changes: [],
            tags: ['数学'],
            suggestion: {
              headline: '可与第二章笔记关联',
              body: '这份资料延续了上一章的方法。',
              confidence: 0.9,
              action: {
                label: '整理关联',
                prompt: '请基于高数第三章的分析，整理与第二章的关联。',
              },
            },
          }),
          usage: {
            promptTokens: 120,
            completionTokens: 20,
            totalTokens: 140,
            cachedTokens: 40,
            rounds: 1,
          },
        }
      },
      providerReady: () => true,
      canNotify: () => true,
      onSuggestion: (item) => suggestions.push(item.id),
      openPath: async () => undefined,
    })

    await service.init()
    await waitFor(() => service.notes().length === 1)
    await service.drain()
    await waitFor(() => service.notes()[0]?.excerpt !== '')

    const note = service.notes()[0]
    expect(note).toBeDefined()
    expect(note!.ext).toBe('docx')
    expect(note!.createdAt).not.toBe('')
    expect(note!.notePath.replaceAll('\\', '/')).toContain('/docx/')
    const content = await fs.readFile(note!.notePath, 'utf8')
    expect(content).toContain('<!-- aurora:generated:start -->')
    expect(content).toContain('一元二次方程复习资料。')
    expect(content).toContain('hash-v1')
    const view = await service.readNote(note!.id)
    expect(view.content).toContain('一元二次方程复习资料。')
    expect(view.truncated).toBe(false)
    await expect(service.readNote('missing-note')).rejects.toThrow('笔记不存在')
    const index = await fs.readFile(join(knowledge, 'INDEX.md'), 'utf8')
    expect(index).toContain('## docx')
    expect(index).toContain('高数第三章')
    expect(suggestions).toHaveLength(1)
    expect(service.suggestion(suggestions[0]!)?.action?.label).toBe('整理关联')
    expect(service.status().todayAnalyzed).toBe(1)
    expect(service.status().visionEnabled).toBe(false)
    expect(service.status().usage).toEqual({
      promptTokens: 120,
      completionTokens: 20,
      totalTokens: 140,
      cachedTokens: 40,
      rounds: 1,
    })

    expect(service.searchActivityMemory('高数')[0]?.file).toBe('高数第三章.docx')
    const summary = await service.indexBackground(
      false,
      async (texts) => {
        expect(texts[0]).toContain('高数第三章.docx')
        expect(texts[0]).not.toContain(watched)
        expect(texts[0]).not.toContain('求根公式')
        return [{ items: [0], summary: '高数复习', keywords: ['考试'] }]
      },
      new AbortController().signal,
      'all',
    )
    expect(summary).toEqual({ notes: 1, groups: 1 })
    expect(service.searchActivityMemory('考试')[0]?.summary).toBe('高数复习')
    settings.fileAwareness.contentConsentAccepted = false
    expect(service.searchActivityMemory('考试')).toEqual([])
    expect(service.searchActivityMemory('高数')).toEqual([])
    settings.fileAwareness.contentConsentAccepted = true
    const expired = service.setNoteExpiry(note!.id, {
      mode: 'at',
      at: '2099-01-01T00:00:00.000Z',
      preset: 'manual',
    })
    expect(expired.expired).toBe(true)
    expect(service.searchActivityMemory('考试')).toEqual([])
    expect(service.notes().some((item) => item.id === note!.id && item.expired)).toBe(true)
    expect(service.agentNotes()).toEqual([])
    expect(service.agentRecords()).toEqual([])
    expect(service.status().expiredNoteCount).toBe(1)
    await expect(service.readAgentNote(note!.id)).rejects.toThrow('不再提供给 Agent')
    await expect(service.readNote(note!.id)).resolves.toMatchObject({ noteId: note!.id })

    const restored = service.setNoteExpiry(note!.id, { mode: 'never' })
    expect(restored.expired).toBe(false)
    expect(service.agentNotes().some((item) => item.id === note!.id)).toBe(true)
    await expect(service.readAgentNote(note!.id)).resolves.toMatchObject({ noteId: note!.id })

    expect(service.ignoreSuggestion(suggestions[0]!)).toBe(true)
    await service.flush()
    await service.close()
  })

  it('状态按排队、提取、分析、写入推进，完成后清空进度', async () => {
    const root = join(tmpdir(), `aurora-awareness-progress-${randomUUID()}`)
    const watched = join(root, 'docs')
    const knowledge = join(root, 'notes')
    const userData = join(root, 'userData')
    await fs.mkdir(watched, { recursive: true })
    const source = join(watched, '阶段进度.docx')
    await fs.writeFile(source, 'fake docx bytes')

    const settings = createDefaultSettings()
    settings.fileAwareness = {
      enabled: true,
      contentConsentAccepted: true,
      watchedDirs: [watched],
      knowledgeDir: knowledge,
      includeRecent: false,
      suggestionsEnabled: false,
      dailyAnalysisLimit: 20,
      maxFileMb: 100,
      defaultMemoryTtlDays: 0,
      backgroundModel: { providerId: '', model: '' },
    }
    let providerReady = false
    const extractGate = createGate()
    const analyzeGate = createGate()
    const service = new FileAwarenessService({
      userData,
      settings: () => settings,
      logger: createNoopLogger(),
      createWatcher: () => new FakeWatcher(),
      tickMs: 20,
      extract: async () => {
        await extractGate.promise
        return {
          kind: 'document',
          evidence: '文件名：阶段进度.docx\n正文：阶段测试',
          evidenceChars: 16,
          warnings: [],
          degraded: false,
          sourceHash: 'hash-progress-v1',
        }
      },
      analyze: async () => {
        await analyzeGate.promise
        return {
          text: JSON.stringify({
            title: '阶段进度',
            summary: '验证分析阶段。',
            topics: [],
            keyPoints: [],
            relationships: [],
            changes: [],
            tags: ['测试'],
            suggestion: null,
          }),
        }
      },
      providerReady: () => providerReady,
      canNotify: () => false,
      openPath: async () => undefined,
    })
    const stages: string[] = []
    const off = service.onChanged(() => {
      const stage = service.status().analysisProgress?.stage ?? 'idle'
      if (stages.at(-1) !== stage) stages.push(stage)
    })

    await service.init()
    await waitFor(() => service.status().analysisProgress?.stage === 'queued')
    expect(service.status().analysisProgress?.fileName).toBe('阶段进度.docx')

    providerReady = true
    await service.scanNow()
    await waitFor(() => service.status().analysisProgress?.stage === 'extracting')
    extractGate.open()
    await waitFor(() => service.status().analysisProgress?.stage === 'analyzing')
    analyzeGate.open()
    await waitFor(() => service.notes().length === 1)
    await service.drain()

    expect(service.status().analysisProgress).toBeUndefined()
    expect(stages.filter((stage) => stage !== 'idle').slice(0, 4)).toEqual([
      'queued',
      'extracting',
      'analyzing',
      'writing',
    ])
    expect(stages.at(-1)).toBe('idle')

    off()
    await service.close()
  })

  it('连续分析多个文件时不在文件切换处暴露空闲或排队状态', async () => {
    const root = join(tmpdir(), `aurora-awareness-batch-${randomUUID()}`)
    const watched = join(root, 'docs')
    const knowledge = join(root, 'notes')
    const userData = join(root, 'userData')
    await fs.mkdir(watched, { recursive: true })
    await fs.writeFile(join(watched, '第一份.docx'), 'first')
    await fs.writeFile(join(watched, '第二份.docx'), 'second')

    const settings = createDefaultSettings()
    settings.fileAwareness = {
      enabled: true,
      contentConsentAccepted: true,
      watchedDirs: [watched],
      knowledgeDir: knowledge,
      includeRecent: false,
      suggestionsEnabled: false,
      dailyAnalysisLimit: 20,
      maxFileMb: 100,
      defaultMemoryTtlDays: 0,
      backgroundModel: { providerId: '', model: '' },
    }
    let providerReady = false
    const service = new FileAwarenessService({
      userData,
      settings: () => settings,
      logger: createNoopLogger(),
      createWatcher: () => new FakeWatcher(),
      tickMs: 20,
      extract: async (input) => {
        const fileName = basename(input.path)
        return {
          kind: 'document',
          evidence: `文件名：${fileName}\n正文：批量分析`,
          evidenceChars: 20,
          warnings: [],
          degraded: false,
          sourceHash: `hash-${fileName}`,
        }
      },
      analyze: async () => ({
        text: JSON.stringify({
          title: '批量分析',
          summary: '验证连续文件状态。',
          topics: [],
          keyPoints: [],
          relationships: [],
          changes: [],
          tags: ['测试'],
          suggestion: null,
        }),
      }),
      providerReady: () => providerReady,
      canNotify: () => false,
      openPath: async () => undefined,
    })
    const sequence: string[] = []
    const off = service.onChanged(() => {
      const progress = service.status().analysisProgress
      const key = `${progress?.stage ?? 'idle'}:${progress?.fileName ?? ''}`
      if (sequence.at(-1) !== key) sequence.push(key)
    })

    await service.init()
    await waitFor(() => service.status().analysisProgress?.stage === 'queued')

    providerReady = true
    await service.scanNow()
    await waitFor(() => service.notes().length === 2)
    await service.drain()

    const extracting = sequence.filter((item) => item.startsWith('extracting:'))
    expect(extracting).toHaveLength(2)
    const firstIndex = sequence.indexOf(extracting[0]!)
    const secondIndex = sequence.indexOf(extracting[1]!)
    expect(firstIndex).toBeGreaterThanOrEqual(0)
    expect(secondIndex).toBeGreaterThan(firstIndex)
    const between = sequence.slice(firstIndex + 1, secondIndex)
    expect(between.some((item) => item.startsWith('idle'))).toBe(false)
    expect(between.some((item) => item.startsWith('queued'))).toBe(false)
    expect(sequence.slice(secondIndex).filter((item) => item.startsWith('idle'))).toHaveLength(1)

    off()
    await service.close()
  })

  it('视觉开启时把内嵌图片作为同一轮分析输入，并清理临时文件', async () => {
    const root = join(tmpdir(), `aurora-awareness-images-${randomUUID()}`)
    const watched = join(root, 'docs')
    const knowledge = join(root, 'notes')
    const userData = join(root, 'userData')
    await fs.mkdir(watched, { recursive: true })
    const source = join(watched, '电路课程.pptx')
    await fs.writeFile(source, 'fake pptx bytes')

    const settings = createDefaultSettings()
    settings.fileAwareness = {
      enabled: true,
      contentConsentAccepted: true,
      watchedDirs: [watched],
      knowledgeDir: knowledge,
      includeRecent: false,
      suggestionsEnabled: false,
      dailyAnalysisLimit: 20,
      maxFileMb: 100,
      defaultMemoryTtlDays: 0,
      backgroundModel: { providerId: '', model: '' },
    }
    const watcher = new FakeWatcher()
    const analyzedImages: string[][] = []
    const imageContents: Buffer[] = []
    const service = new FileAwarenessService({
      userData,
      settings: () => settings,
      logger: createNoopLogger(),
      createWatcher: () => watcher,
      tickMs: 20,
      extract: async () => ({
        kind: 'document',
        evidence: '文件名：电路课程.pptx\n正文：欧姆定律\n内嵌图片：1 张',
        evidenceChars: 30,
        warnings: [],
        degraded: false,
        sourceHash: 'hash-image-v1',
        documentImages: [
          {
            name: '电路图.png',
            mimeType: 'image/png',
            extension: 'png',
            dataBase64: Buffer.from([1, 2, 3, 4]).toString('base64'),
          },
        ],
      }),
      analyze: async (input: AwarenessAnalyzeRequest) => {
        analyzedImages.push([...(input.images ?? [])])
        if (input.images?.[0] !== undefined) {
          imageContents.push(await fs.readFile(input.images[0]))
        }
        return {
          text: JSON.stringify({
            title: '电路课程',
            summary: '包含电路图。',
            topics: [],
            keyPoints: [],
            relationships: [],
            changes: [],
            tags: ['物理'],
            suggestion: null,
          }),
        }
      },
      providerReady: () => true,
      visionReady: () => true,
      canNotify: () => false,
      openPath: async () => undefined,
    })

    await service.init()
    await waitFor(() => service.notes().length === 1)
    await service.drain()

    expect(analyzedImages).toHaveLength(1)
    expect(analyzedImages[0]).toHaveLength(1)
    expect(imageContents[0]?.equals(Buffer.from([1, 2, 3, 4]))).toBe(true)
    expect(service.status().visionEnabled).toBe(true)
    await expect(fs.readFile(analyzedImages[0]![0]!)).rejects.toThrow()
    await service.close()
  })

  it('状态 v2 只回填一次历史用量，重启不重复累计', async () => {
    const root = join(tmpdir(), `aurora-awareness-usage-${randomUUID()}`)
    const userData = join(root, 'userData')
    const settings = createDefaultSettings()
    const first = new FileAwarenessService({
      userData,
      settings: () => settings,
      logger: createNoopLogger(),
      extract: async () => {
        throw new Error('not used')
      },
      analyze: async () => ({ text: '{}' }),
      providerReady: () => true,
      canNotify: () => false,
      initialUsage: async () => ({
        promptTokens: 100,
        completionTokens: 20,
        totalTokens: 120,
        cachedTokens: 40,
        rounds: 1,
      }),
    })
    await first.init()
    expect(first.status().usage?.totalTokens).toBe(120)
    await first.flush()
    await first.close()

    const second = new FileAwarenessService({
      userData,
      settings: () => settings,
      logger: createNoopLogger(),
      extract: async () => {
        throw new Error('not used')
      },
      analyze: async () => ({ text: '{}' }),
      providerReady: () => true,
      canNotify: () => false,
      initialUsage: async () => ({
        promptTokens: 900,
        completionTokens: 100,
        totalTokens: 1_000,
        cachedTokens: 0,
        rounds: 9,
      }),
    })
    await second.init()
    expect(second.status().usage?.totalTokens).toBe(120)
    await second.close()
  })

  it('递归扫描子目录中的图片与常见文档，legacy Office 不分析', async () => {
    const root = join(tmpdir(), `aurora-awareness-formats-${randomUUID()}`)
    const watched = join(root, 'files')
    const knowledge = join(root, 'notes')
    const userData = join(root, 'userData')
    const nested = join(watched, '章节', '更深一层')
    await fs.mkdir(nested, { recursive: true })
    const png = Buffer.alloc(24)
    png.writeUInt32BE(0x89504e47, 0)
    png.writeUInt32BE(16, 16)
    png.writeUInt32BE(16, 20)
    await fs.writeFile(join(nested, '示意图.png'), png)
    await fs.writeFile(join(nested, '讲义.pdf'), 'fake pdf')
    await fs.writeFile(join(nested, '说明.txt'), '一段说明文字')
    await fs.writeFile(join(watched, '旧资料.doc'), 'legacy')

    const settings = createDefaultSettings()
    settings.fileAwareness = {
      enabled: true,
      contentConsentAccepted: true,
      watchedDirs: [watched],
      knowledgeDir: knowledge,
      includeRecent: false,
      suggestionsEnabled: false,
      dailyAnalysisLimit: 20,
      maxFileMb: 100,
      defaultMemoryTtlDays: 0,
      backgroundModel: { providerId: '', model: '' },
    }
    const seenExts: string[] = []
    const service = new FileAwarenessService({
      userData,
      settings: () => settings,
      logger: createNoopLogger(),
      createWatcher: () => new FakeWatcher(),
      tickMs: 20,
      extract: async (input) => {
        seenExts.push(input.ext)
        return {
          kind: input.ext === 'png' ? 'image' : 'document',
          evidence: `结构化证据：${input.ext}`,
          evidenceChars: 20,
          warnings: [],
          degraded: false,
          sourceHash: `hash-${input.ext}`,
          ...(input.ext !== 'png' || !input.includeImages
            ? {}
            : {
                documentImages: [
                  {
                    name: '示意图.png',
                    mimeType: 'image/png',
                    extension: 'png',
                    dataBase64: png.toString('base64'),
                  },
                ],
              }),
        }
      },
      analyze: async () => ({
        text: JSON.stringify({
          title: '感知笔记',
          summary: '完成结构化分析。',
          topics: [],
          keyPoints: [],
          relationships: [],
          changes: [],
          tags: [],
          suggestion: null,
        }),
      }),
      providerReady: () => true,
      visionReady: () => true,
      canNotify: () => false,
      openPath: async () => undefined,
    })

    service.setAgentBusy(true)
    await service.init()
    await waitFor(() => service.status().queueDepth === 3)
    expect(service.status().waitingForAgent).toBe(true)
    expect(seenExts).toEqual([])
    service.setAgentBusy(false)
    await waitFor(() => service.notes().length === 3)
    await service.drain()
    expect(new Set(seenExts)).toEqual(new Set(['png', 'pdf', 'txt']))
    expect(
      service
        .notes()
        .map((note) => note.ext)
        .sort(),
    ).toEqual(['pdf', 'png', 'txt'])
    expect(service.notes().some((note) => note.ext === 'doc')).toBe(false)
    expect(service.records().map((record) => record.status)).toEqual(['done', 'done', 'done'])
    const beforeRescan = service.records().length
    expect(await service.scanNow()).toBe(3)
    await service.drain()
    expect(service.records().length).toBe(beforeRescan)
    await service.close()
  })

  it('源文件删除时同步删除 Markdown、状态项、索引与版本备份', async () => {
    const root = join(tmpdir(), `aurora-awareness-unlink-${randomUUID()}`)
    const watched = join(root, 'docs')
    const knowledge = join(root, 'notes')
    const userData = join(root, 'userData')
    await fs.mkdir(watched, { recursive: true })
    const source = join(watched, '待删除.docx')
    await fs.writeFile(source, 'fake docx bytes')

    const settings = createDefaultSettings()
    settings.fileAwareness = {
      enabled: true,
      contentConsentAccepted: true,
      watchedDirs: [watched],
      knowledgeDir: knowledge,
      includeRecent: false,
      suggestionsEnabled: false,
      dailyAnalysisLimit: 20,
      maxFileMb: 100,
      defaultMemoryTtlDays: 0,
      backgroundModel: { providerId: '', model: '' },
    }
    const watcher = new FakeWatcher()
    const service = new FileAwarenessService({
      userData,
      settings: () => settings,
      logger: createNoopLogger(),
      createWatcher: () => watcher,
      tickMs: 20,
      extract: async () => ({
        kind: 'document',
        evidence: '文件名：待删除.docx\n正文：删除验证',
        evidenceChars: 18,
        warnings: [],
        degraded: false,
        sourceHash: 'hash-unlink-v1',
      }),
      analyze: async () => ({
        text: JSON.stringify({
          title: '待删除笔记',
          summary: '用于验证源文件删除。',
          topics: [],
          keyPoints: [],
          relationships: [],
          changes: [],
          tags: ['测试'],
          suggestion: null,
        }),
      }),
      providerReady: () => true,
      canNotify: () => false,
      openPath: async () => undefined,
    })

    await service.init()
    await waitFor(() => service.notes().length === 1)
    await service.drain()
    const note = service.notes()[0]!

    watcher.emit('unlink', source)
    await waitFor(() => service.notes().length === 0)
    await expect(fs.stat(note.notePath)).rejects.toThrow()
    await expect(fs.stat(join(userData, 'file-awareness', 'versions', note.id))).rejects.toThrow()
    expect(
      service
        .records()
        .some(
          (record) => record.kind === 'delete' && record.summary === '源文件已删除，已同步删除记忆',
        ),
    ).toBe(true)
    const index = await fs.readFile(join(knowledge, 'INDEX.md'), 'utf8')
    expect(index).not.toContain('待删除笔记')
    await service.close()
  })

  it('启动时核对并删除应用离线期间消失的源文件记忆', async () => {
    const root = join(tmpdir(), `aurora-awareness-offline-unlink-${randomUUID()}`)
    const watched = join(root, 'docs')
    const knowledge = join(root, 'notes')
    const userData = join(root, 'userData')
    await fs.mkdir(watched, { recursive: true })
    const source = join(watched, '离线删除.docx')
    await fs.writeFile(source, 'fake docx bytes')

    const settings = createDefaultSettings()
    settings.fileAwareness = {
      enabled: true,
      contentConsentAccepted: true,
      watchedDirs: [watched],
      knowledgeDir: knowledge,
      includeRecent: false,
      suggestionsEnabled: false,
      dailyAnalysisLimit: 20,
      maxFileMb: 100,
      defaultMemoryTtlDays: 0,
      backgroundModel: { providerId: '', model: '' },
    }
    const createService = (): FileAwarenessService =>
      new FileAwarenessService({
        userData,
        settings: () => settings,
        logger: createNoopLogger(),
        createWatcher: () => new FakeWatcher(),
        tickMs: 20,
        extract: async () => ({
          kind: 'document',
          evidence: '文件名：离线删除.docx\n正文：离线删除验证',
          evidenceChars: 24,
          warnings: [],
          degraded: false,
          sourceHash: 'hash-offline-unlink-v1',
        }),
        analyze: async () => ({
          text: JSON.stringify({
            title: '离线删除笔记',
            summary: '用于验证启动核对。',
            topics: [],
            keyPoints: [],
            relationships: [],
            changes: [],
            tags: ['测试'],
            suggestion: null,
          }),
        }),
        providerReady: () => true,
        canNotify: () => false,
        openPath: async () => undefined,
      })

    const first = createService()
    await first.init()
    await waitFor(() => first.notes().length === 1)
    await first.drain()
    const notePath = first.notes()[0]!.notePath
    await first.close()

    await fs.unlink(source)
    const second = createService()
    await second.init()
    await waitFor(() => second.notes().length === 0)
    await expect(fs.stat(notePath)).rejects.toThrow()
    expect(second.records().some((record) => record.kind === 'delete')).toBe(true)
    await second.close()
  })

  it('完整重置删除管理的笔记与状态，保留配置和无关文件且不自动重建', async () => {
    const root = join(tmpdir(), `aurora-awareness-reset-${randomUUID()}`)
    const watched = join(root, 'docs')
    const knowledge = join(root, 'notes')
    const userData = join(root, 'userData')
    await fs.mkdir(watched, { recursive: true })
    await fs.writeFile(join(watched, '待重置.docx'), 'fake docx bytes')

    const settings = createDefaultSettings()
    settings.fileAwareness = {
      enabled: true,
      contentConsentAccepted: true,
      watchedDirs: [watched],
      knowledgeDir: knowledge,
      includeRecent: false,
      suggestionsEnabled: false,
      dailyAnalysisLimit: 20,
      maxFileMb: 100,
      defaultMemoryTtlDays: 0,
      backgroundModel: { providerId: '', model: '' },
    }
    const watchers: FakeWatcher[] = []
    let removedSessions = 0
    const service = new FileAwarenessService({
      userData,
      settings: () => settings,
      logger: createNoopLogger(),
      createWatcher: () => {
        const watcher = new FakeWatcher()
        watchers.push(watcher)
        return watcher
      },
      tickMs: 20,
      extract: async () => ({
        kind: 'document',
        evidence: '文件名：待重置.docx\n正文：重置验证',
        evidenceChars: 18,
        warnings: [],
        degraded: false,
        sourceHash: 'hash-reset-v1',
      }),
      analyze: async () => ({
        text: JSON.stringify({
          title: '待重置',
          summary: '用于验证完整重置。',
          topics: [],
          keyPoints: [],
          relationships: [],
          changes: [],
          tags: ['测试'],
          suggestion: null,
        }),
        usage: {
          promptTokens: 10,
          completionTokens: 5,
          totalTokens: 15,
          cachedTokens: 0,
          rounds: 1,
        },
      }),
      providerReady: () => true,
      canNotify: () => false,
      removeAwarenessSessions: async () => {
        removedSessions += 1
      },
      openPath: async () => undefined,
    })

    await service.init()
    await waitFor(() => service.notes().length === 1)
    await service.drain()
    const notePath = service.notes()[0]!.notePath
    const unrelatedPath = join(knowledge, 'keep.txt')
    await fs.writeFile(unrelatedPath, 'keep me')

    await service.suspend()
    await service.resetAll()

    expect(removedSessions).toBe(1)
    expect(service.notes()).toEqual([])
    expect(service.records()).toEqual([])
    expect(service.status().queueDepth).toBe(0)
    expect(service.status().usage).toBeUndefined()
    await expect(fs.stat(notePath)).rejects.toThrow()
    await expect(fs.readFile(unrelatedPath, 'utf8')).resolves.toBe('keep me')
    expect(service.status().active).toBe(false)
    expect(watchers).toHaveLength(1)
    await service.resume()
    expect(service.status().active).toBe(true)
    expect(watchers).toHaveLength(2)
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(service.status().queueDepth).toBe(0)
    expect(service.notes()).toEqual([])
    await service.close()
  })

  it('游戏模式挂起时停止监听与定时器，恢复后重新武装且不改配置', async () => {
    const root = join(tmpdir(), `aurora-awareness-suspend-${randomUUID()}`)
    const watched = join(root, 'docs')
    const knowledge = join(root, 'notes')
    const userData = join(root, 'userData')
    await fs.mkdir(watched, { recursive: true })
    await fs.mkdir(knowledge, { recursive: true })
    const settings = createDefaultSettings()
    settings.fileAwareness = {
      enabled: true,
      contentConsentAccepted: true,
      watchedDirs: [watched],
      knowledgeDir: knowledge,
      includeRecent: false,
      suggestionsEnabled: false,
      dailyAnalysisLimit: 20,
      maxFileMb: 100,
      defaultMemoryTtlDays: 0,
      backgroundModel: { providerId: '', model: '' },
    }
    const watchers: FakeWatcher[] = []
    const service = new FileAwarenessService({
      userData,
      settings: () => settings,
      logger: createNoopLogger(),
      createWatcher: () => {
        const watcher = new FakeWatcher()
        watchers.push(watcher)
        return watcher
      },
      tickMs: 20,
      extract: async () => {
        throw new Error('not used')
      },
      analyze: async () => ({ text: '{}' }),
      providerReady: () => true,
      canNotify: () => false,
      openPath: async () => undefined,
    })

    await service.init()
    expect(watchers).toHaveLength(1)
    expect(service.status().active).toBe(true)

    await service.suspend()
    expect(service.status().active).toBe(false)
    expect(watchers[0]?.closed).toBe(true)
    expect(settings.fileAwareness.enabled).toBe(true)

    await service.resume()
    expect(watchers).toHaveLength(2)
    expect(service.status().active).toBe(true)
    await service.close()
  })
})
