import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentTraceRecord } from '@aurora/agent-core'
import { createMemoryLogger } from '@aurora/shared'
import { sanitizeTraceText, TraceWriter, TRACE_RETENTION_FILES } from './trace.js'

const dirs: string[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'aurora-trace-'))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

function record(overrides: Partial<AgentTraceRecord> = {}): AgentTraceRecord {
  return {
    version: 1,
    requestId: 'req-1',
    sessionId: 's-1',
    origin: 'chat',
    model: 'gpt-test',
    providerId: 'p-1',
    startedAt: '2026-12-23T01:00:00.000Z',
    endedAt: '2026-12-23T01:00:01.000Z',
    durationMs: 1000,
    status: 'done',
    rounds: [],
    compactions: [],
    retries: [],
    ...overrides,
  }
}

describe('TraceWriter', () => {
  it('开关关闭时零落盘：不创建目录也不写文件', async () => {
    const root = await tempDir()
    const dir = join(root, 'traces')
    const writer = new TraceWriter({
      dir,
      enabled: () => false,
      now: () => new Date('2026-12-23T01:00:00.000Z'),
    })
    writer.write(record())
    await writer.close()
    expect(await readdir(root)).toEqual([])
  })

  it('开启后按天写 JSONL，并对错误消息做凭据脱敏', async () => {
    const root = await tempDir()
    const dir = join(root, 'traces')
    const writer = new TraceWriter({
      dir,
      enabled: () => true,
      now: () => new Date('2026-12-23T01:00:00.000Z'),
    })
    writer.write(
      record({
        status: 'error',
        error: {
          code: 'E_AUTH',
          message: 'Authorization: Bearer sk-secret123456789 failed api_key=abc123',
        },
        diagnostics: {
          objectiveVersion: 2,
          repairs: 1,
          unresolvedEffects: 0,
          modelProfileVersion: 'output-1024-v1',
          parentJobId: 'parent-job',
          ...{ document: 'FAKE-SECRET-DOCUMENT', stack: 'C:/private/sample.ts' },
        },
      }),
    )
    writer.write(record({ requestId: 'req-2' }))
    await writer.close()
    const names = await readdir(dir)
    expect(names).toEqual(['trace-2026-12-23.jsonl'])
    const lines = (await readFile(join(dir, names[0]!), 'utf8')).trim().split('\n')
    expect(lines).toHaveLength(2)
    const first = JSON.parse(lines[0]!) as AgentTraceRecord
    expect(first.status).toBe('error')
    expect(first.version).toBe(2)
    expect(first.diagnostics).toMatchObject({
      objectiveVersion: 2,
      repairs: 1,
      parentJobId: 'parent-job',
    })
    expect(lines[0]).not.toMatch(/FAKE-SECRET|private\/sample/)
    expect(first.error?.message).not.toContain('sk-secret')
    expect(first.error?.message).not.toContain('abc123')
    expect((JSON.parse(lines[1]!) as AgentTraceRecord).requestId).toBe('req-2')
  })

  it('写失败降级为 warn 且 close 不抛出', async () => {
    const root = await tempDir()
    const blocker = join(root, 'not-a-dir')
    await writeFile(blocker, 'x', 'utf8')
    const logger = createMemoryLogger()
    const writer = new TraceWriter({
      dir: join(blocker, 'traces'),
      enabled: () => true,
      logger,
      now: () => new Date('2026-12-23T01:00:00.000Z'),
    })
    writer.write(record())
    await expect(writer.close()).resolves.toBeUndefined()
    expect(logger.entries.some((line) => line.includes('[warn]') && line.includes('trace'))).toBe(
      true,
    )
  })

  it(`只保留最近 ${TRACE_RETENTION_FILES} 份日文件`, async () => {
    const root = await tempDir()
    const dir = join(root, 'traces')
    await mkdir(dir)
    for (let day = 1; day <= TRACE_RETENTION_FILES + 1; day += 1) {
      const name = `trace-2026-12-${String(day).padStart(2, '0')}.jsonl`
      await writeFile(join(dir, name), '', 'utf8')
    }
    const writer = new TraceWriter({
      dir,
      enabled: () => true,
      now: () => new Date('2026-12-23T01:00:00.000Z'),
    })
    writer.write(record())
    await writer.close()
    const names = (await readdir(dir)).sort()
    expect(names).toHaveLength(TRACE_RETENTION_FILES)
    expect(names).not.toContain('trace-2026-12-01.jsonl')
    expect(names).toContain('trace-2026-12-23.jsonl')
  })

  it('sanitizeTraceText 覆盖 Bearer、sk- 与键值形式', () => {
    const text = sanitizeTraceText('Bearer abc.def sk-1234567890 token=xyz password: p@ss')
    expect(text).not.toContain('abc.def')
    expect(text).not.toContain('1234567890')
    expect(text).not.toContain('xyz')
    expect(text).not.toContain('p@ss')
  })
})
