/**
 * 副作用追加日志端口单测（docs/06 §4.1.1，阶段 03 T03.2）。
 *
 * 与 job 文件存储共用 `FileSystemPort` 口径，用内存文件系统桩运行：
 * - 反例：并发首读不返回空账本；日志损坏 / 缺 header / 中段坏行 / seq 断裂阻断恢复；
 *   双写者被拒；损坏后 append 拒绝；已开始步骤的重复 start 不落盘；
 * - 正例：逐条持久确认、seq 严格递增、幂等重复不重复写盘、尾部残行可丢弃且不丢掉已确认记录、
 *   重开后读到一致状态、单写者并发 append 串行不撞 seq。
 */
import { describe, expect, it } from 'vitest'
import type { FileSystemPort } from '@aurora/shared'
import {
  EFFECT_LOG_VERSION,
  EffectLogCorruptError,
  EffectLogLockedError,
  EffectLogRejectedError,
  createFileEffectLog,
  effectLogPath,
  normalizeEffectId,
  parseEffectLog,
  type EffectLogRef,
} from './effect-log.js'
import type { EffectLogRecord, EffectStepRef } from './effects.js'

const DIR = 'C:\\aurora-test\\effects'
const REF: EffectLogRef = { sessionId: 's1', jobId: 'job-1' }
const STEP: EffectStepRef = {
  sessionId: 's1',
  jobId: 'job-1',
  instructionVersion: 'instr-1',
  round: 0,
  callId: 'call-1',
}

/** 内存文件系统桩：支持 appendFile 与并发写入计数（不需要磁盘）。 */
class MemoryFs implements FileSystemPort {
  readonly files = new Map<string, string>()
  readonly appended: Array<{ path: string; content: string }> = []
  writes = 0
  failNextAppend = false

  exists(path: string): Promise<boolean> {
    return Promise.resolve(this.files.has(path))
  }

  readFile(path: string): Promise<string> {
    const content = this.files.get(path)
    if (content === undefined) return Promise.reject(new Error(`ENOENT: ${path}`))
    return Promise.resolve(content)
  }

  async writeFileAtomic(path: string, content: string): Promise<void> {
    this.writes += 1
    // 让出微任务，制造真实并发窗口
    await Promise.resolve()
    this.files.set(path, content)
  }

  async appendFile(path: string, content: string): Promise<void> {
    await Promise.resolve()
    if (this.failNextAppend) {
      this.failNextAppend = false
      throw new Error('EIO: 模拟追加失败')
    }
    this.appended.push({ path, content })
    this.files.set(path, `${this.files.get(path) ?? ''}${content}`)
  }

  rename(from: string, to: string): Promise<void> {
    const content = this.files.get(from)
    if (content === undefined) return Promise.reject(new Error(`ENOENT: ${from}`))
    this.files.set(to, content)
    this.files.delete(from)
    return Promise.resolve()
  }

  remove(path: string): Promise<void> {
    this.files.delete(path)
    return Promise.resolve()
  }

  mkdirp(): Promise<void> {
    return Promise.resolve()
  }

  readdir(path: string): Promise<string[]> {
    const prefix = `${path}\\`
    const names = new Set<string>()
    for (const file of this.files.keys()) {
      if (file.startsWith(prefix)) names.add(file.slice(prefix.length))
    }
    return Promise.resolve([...names])
  }
}

function intent(overrides: Partial<EffectLogRecord & { attempt?: number }> = {}): EffectLogRecord {
  return {
    type: 'intent',
    ...STEP,
    attempt: 1,
    at: '2026-12-27T00:00:00.000Z',
    semantics: 'verifiable-write',
    tool: 'write_file',
    targetDigest: 'sha256:target',
    expectedDigest: 'sha256:expected',
    ...overrides,
  } as EffectLogRecord
}

function rec(
  type: 'snapshot' | 'start' | 'result' | 'verify' | 'reconcile' | 'projection',
  overrides: Record<string, unknown> = {},
): EffectLogRecord {
  return {
    type,
    ...STEP,
    attempt: 1,
    at: '2026-12-27T00:00:01.000Z',
    ...overrides,
  } as EffectLogRecord
}

function setup(): { fs: MemoryFs; port: ReturnType<typeof createFileEffectLog>; path: string } {
  const fs = new MemoryFs()
  const port = createFileEffectLog({ dir: DIR, fs })
  return { fs, port, path: effectLogPath(DIR, REF) }
}

describe('effect-log 正例', () => {
  it('250 步重开后仍可核对第一步的快照与结果', async () => {
    const { fs, port } = setup()
    const writer = port.openWriter(REF)
    for (let n = 1; n <= 250; n++) {
      const ref = { callId: 'call-' + n, round: n - 1 }
      await writer.append(intent(ref))
      await writer.append(rec('snapshot', { ...ref, snapshotId: 'snap-' + n }))
      await writer.append(rec('start', ref))
      await writer.append(rec('result', { ...ref, ok: true, summaryDigest: 'sha256:result-' + n }))
    }
    writer.close()
    const restored = await createFileEffectLog({ dir: DIR, fs }).read(REF)
    expect(restored.recoveryAllowed).toBe(true)
    expect(restored.lastSeq).toBe(1000)
    const steps = Object.values(restored.state.steps)
    expect(steps).toHaveLength(250)
    const first = steps.find((step) => step.ref.callId === 'call-1')
    expect(first?.status).toBe('result')
    expect(first?.snapshotId).toBe('snap-1')
    expect(first?.result?.summaryDigest).toBe('sha256:result-1')
  }, 30000)

  it('逐条持久确认：header + 记录落盘、seq 从 1 递增、重开读到一致状态', async () => {
    const { fs, port, path } = setup()
    const writer = port.openWriter(REF)
    const a = await writer.append(intent())
    expect(a.seq).toBe(1)
    expect(a.duplicate).toBe(false)
    const b = await writer.append(rec('snapshot', { snapshotId: 'snap-1' }))
    expect(b.seq).toBe(2)
    const c = await writer.append(rec('start'))
    expect(c.seq).toBe(3)
    writer.close()

    const raw = await fs.readFile(path)
    const lines = raw.trimEnd().split('\n')
    expect(lines).toHaveLength(4)
    expect(JSON.parse(lines[0] ?? '')).toEqual({
      type: 'header',
      version: EFFECT_LOG_VERSION,
      sessionId: 's1',
      jobId: 'job-1',
    })
    expect(JSON.parse(lines[3] ?? '')).toMatchObject({ type: 'record', seq: 3 })

    const reopened = await port.read(REF)
    expect(reopened.exists).toBe(true)
    expect(reopened.corruption).toBeUndefined()
    expect(reopened.recoveryAllowed).toBe(true)
    expect(reopened.records).toHaveLength(3)
    expect(reopened.lastSeq).toBe(3)
    expect(Object.values(reopened.state.steps)[0]?.status).toBe('started')
  })

  it('幂等的重复记录不再次写盘，seq 不前进', async () => {
    const { fs, port } = setup()
    const writer = port.openWriter(REF)
    await writer.append(intent())
    const before = fs.appended.length
    const dup = await writer.append(intent())
    expect(dup.duplicate).toBe(true)
    expect(dup.seq).toBe(1)
    expect(fs.appended.length).toBe(before)
    writer.close()
  })

  it('单写者并发 append 串行排队，seq 不重复且每条确认后才返回', async () => {
    const { fs, port } = setup()
    const writer = port.openWriter(REF)
    await writer.append(intent())
    await writer.append(rec('snapshot', { snapshotId: 'snap-1' }))
    const results = await Promise.all([
      writer.append(rec('start')),
      writer.append(rec('start')),
    ]).catch((error: unknown) => error)
    // 第二个 start 被状态机拒绝（已经开始的步骤不能重复开始）
    expect(results).toBeInstanceOf(EffectLogRejectedError)
    writer.close()
    const lines = (await fs.readFile(effectLogPath(DIR, REF))).trimEnd().split('\n')
    expect(lines).toHaveLength(4) // header + intent + snapshot + 一个 start
  })

  it('尾部残行（强停留下的半行）被丢弃但不影响已确认记录，且清理后可继续追加', async () => {
    const { fs, port, path } = setup()
    const writer = port.openWriter(REF)
    await writer.append(intent())
    await writer.append(rec('snapshot', { snapshotId: 'snap-1' }))
    writer.close()
    // 模拟半行
    fs.files.set(path, `${fs.files.get(path) ?? ''}{"type":"record","seq":3,"rec`)
    const broken = await port.read(REF)
    expect(broken.trailingPartial).toBe(true)
    expect(broken.corruption).toBeUndefined()
    expect(broken.recoveryAllowed).toBe(true)
    expect(broken.records).toHaveLength(2)
    expect(broken.lastSeq).toBe(2)

    const writer2 = port.openWriter(REF)
    const started = await writer2.append(rec('start'))
    expect(started.seq).toBe(3)
    writer2.close()
    const clean = await port.read(REF)
    expect(clean.trailingPartial).toBe(false)
    expect(clean.corruption).toBeUndefined()
    expect(clean.records).toHaveLength(3)
    expect(clean.state.steps[Object.keys(clean.state.steps)[0] ?? '']?.status).toBe('started')
  })

  it('两个不同 job 的日志互不干扰；removeSession 清掉该会话日志', async () => {
    const { fs, port } = setup()
    const other: EffectLogRef = { sessionId: 's1', jobId: 'job-2' }
    const w1 = port.openWriter(REF)
    const w2 = port.openWriter(other)
    await w1.append(intent())
    await w2.append(intent({ jobId: 'job-2' }))
    w1.close()
    w2.close()
    expect((await port.listJobIds('s1')).sort()).toEqual(['job-1', 'job-2'])
    await port.removeSession('s1')
    expect(await port.listJobIds('s1')).toEqual([])
    expect((await port.read(REF)).exists).toBe(false)
    // 不存在目录按空列表处理
    expect(await port.listJobIds('nope')).toEqual([])
    expect(fs.files.size).toBe(0)
  })

  it('jobId / sessionId 归一化防路径穿越', () => {
    expect(normalizeEffectId('../../x')).toBe('______x')
    expect(effectLogPath(DIR, { sessionId: '../../../evil', jobId: '../job' })).toContain(
      '______evil',
    )
  })
})

describe('effect-log 反例', () => {
  it('同一日志双写者被拒绝（单写者）', () => {
    const { port } = setup()
    const first = port.openWriter(REF)
    expect(() => port.openWriter(REF)).toThrow(EffectLogLockedError)
    first.close()
    // 关闭后可重新取得
    const second = port.openWriter(REF)
    second.close()
  })

  it('写者关闭后再 append 被拒绝', async () => {
    const { port } = setup()
    const writer = port.openWriter(REF)
    writer.close()
    await expect(writer.append(intent())).rejects.toThrow('副作用日志写者已关闭')
  })

  it('缺意图直接开始、重复 start 等被状态机拒绝，且不写盘', async () => {
    const { fs, port } = setup()
    const writer = port.openWriter(REF)
    await expect(writer.append(rec('start'))).rejects.toBeInstanceOf(EffectLogRejectedError)
    expect(fs.appended).toHaveLength(0)
    await writer.append(intent())
    await writer.append(rec('snapshot', { snapshotId: 'snap-1' }))
    await writer.append(rec('start'))
    const count = fs.appended.length
    await expect(writer.append(rec('start'))).rejects.toBeInstanceOf(EffectLogRejectedError)
    expect(fs.appended.length).toBe(count)
    writer.close()
  })

  it('追加失败（磁盘满 / EIO）时抛错且不留下半条记录', async () => {
    const { fs, port, path } = setup()
    const writer = port.openWriter(REF)
    await writer.append(intent())
    const before = fs.files.get(path)
    fs.failNextAppend = true
    await expect(writer.append(rec('snapshot', { snapshotId: 'snap-1' }))).rejects.toThrow(
      '模拟追加失败',
    )
    expect(fs.files.get(path)).toBe(before)
    // 下一帧仍能正常追加
    const ok = await writer.append(rec('snapshot', { snapshotId: 'snap-1' }))
    expect(ok.seq).toBe(2)
    writer.close()
  })

  it('中段非法 JSON 行阻断恢复（recoveryAllowed=false），且拒绝再写入', async () => {
    const { fs, port, path } = setup()
    const writer = port.openWriter(REF)
    await writer.append(intent())
    await writer.append(rec('snapshot', { snapshotId: 'snap-1' }))
    writer.close()
    const raw = fs.files.get(path) ?? ''
    const lines = raw.trimEnd().split('\n')
    // 把第二行换成坏行（不是尾行）
    lines[1] = '{bad json'
    fs.files.set(path, `${lines.join('\n')}\n`)
    const broken = await port.read(REF)
    expect(broken.trailingPartial).toBe(false)
    expect(broken.corruption?.kind).toBe('mid-file')
    expect(broken.recoveryAllowed).toBe(false)
    const w2 = port.openWriter(REF)
    await expect(w2.append(rec('start'))).rejects.toBeInstanceOf(EffectLogCorruptError)
    w2.close()
  })

  it('缺 header / header 归属不符 / seq 断裂 / 非法记录均阻断恢复', async () => {
    const header = JSON.stringify({
      type: 'header',
      version: EFFECT_LOG_VERSION,
      sessionId: 's1',
      jobId: 'job-1',
    })
    const recordLine = (seq: number, body: EffectLogRecord): string =>
      JSON.stringify({ type: 'record', seq, record: body })

    // 缺 header：首行直接是记录
    const noHeader = parseEffectLog(`${recordLine(1, intent())}\n`, REF)
    expect(noHeader.corruption?.kind).toBe('header')
    expect(noHeader.recoveryAllowed).toBe(false)

    // header 归属不符
    const wrong = parseEffectLog(`${header.replace('job-1', 'other')}\n`, REF)
    expect(wrong.corruption?.kind).toBe('header')

    // seq 断裂（1 之后直接 3）
    const gap = `${[header, recordLine(1, intent()), recordLine(3, rec('start'))].join('\n')}\n`
    const gapResult = parseEffectLog(gap, REF)
    expect(gapResult.corruption?.kind).toBe('sequence')
    expect(gapResult.recoveryAllowed).toBe(false)

    // 非法记录形状
    const bad = `${[header, JSON.stringify({ type: 'record', seq: 1, record: { type: 'start' } })].join('\n')}\n`
    const badResult = parseEffectLog(bad, REF)
    expect(badResult.corruption?.kind).toBe('invalid-record')

    // 未知行类型
    const unknown = parseEffectLog(`${header}\n{"type":"weird"}\n`, REF)
    expect(unknown.corruption?.kind).toBe('mid-file')
  })

  it('空文件 = 合法空账本；只有 header 也是合法空账本', async () => {
    const header = JSON.stringify({
      type: 'header',
      version: EFFECT_LOG_VERSION,
      sessionId: 's1',
      jobId: 'job-1',
    })
    const empty = parseEffectLog('', REF)
    expect(empty.exists).toBe(true)
    expect(empty.corruption).toBeUndefined()
    expect(empty.records).toEqual([])
    expect(empty.recoveryAllowed).toBe(true)
    const headerOnly = parseEffectLog(`${header}\n`, REF)
    expect(headerOnly.corruption).toBeUndefined()
    expect(headerOnly.recoveryAllowed).toBe(true)
    expect(headerOnly.lastSeq).toBe(0)
  })
})
