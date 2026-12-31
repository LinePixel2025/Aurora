import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { encodeTracePage, readTracePage } from './trace-query.js'
import { TraceWriter } from './trace.js'

const folders: string[] = []

async function folder(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aurora-trace-query-'))
  folders.push(directory)
  return directory
}

afterEach(async () => {
  await Promise.all(
    folders.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  )
})

const time = '2026-12-29T11:00:00.000Z'
function row(requestId: string, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    version: 1,
    requestId,
    sessionId: 'case',
    origin: 'chat',
    model: 'local-model',
    providerId: 'fixture',
    endedAt: time,
    durationMs: 500,
    status: 'done',
    rounds: [],
    retries: [],
    compactions: [],
    ...overrides,
  })
}

describe('local trace query', () => {
  it('reads old and new records with stable pages for tied timestamps and reports damaged lines', async () => {
    const directory = await folder()
    await writeFile(join(directory, 'trace-2026-12-28.jsonl'), row('first') + '\nmalformed\n')
    await writeFile(
      join(directory, 'trace-2026-12-29.jsonl'),
      [
        row('second', {
          version: 2,
          status: 'paused',
          pendingReason: 'verification',
          diagnostics: { objectiveVersion: 2, repairs: 1 },
        }),
        row('third'),
      ].join('\n') + '\n',
    )
    const first = await readTracePage(directory, false, { limit: 1 })
    expect(first).toMatchObject({
      enabled: false,
      invalidLines: 1,
      records: [{ requestId: 'third' }],
    })
    expect(first.nextCursor).toBeDefined()
    const second = await readTracePage(directory, false, { limit: 1, cursor: first.nextCursor! })
    expect(second.records).toMatchObject([
      { requestId: 'second', category: 'verification', objectiveVersion: 2, repairs: 1 },
    ])
    const third = await readTracePage(directory, false, { limit: 1, cursor: second.nextCursor! })
    expect(third.records.map(({ requestId }) => requestId)).toEqual(['first'])
    expect(third.nextCursor).toBeUndefined()
    expect(
      (await readTracePage(directory, true, { status: 'paused', from: time, until: time })).records,
    ).toHaveLength(1)
    expect(
      (await readTracePage(directory, true, { from: '2026-12-30T00:00:00.000Z' })).records,
    ).toEqual([])
  })

  it('never passes through free-form legacy data or arbitrary query paths', async () => {
    const directory = await folder()
    await writeFile(
      join(directory, 'trace-2026-12-29.jsonl'),
      row('secret-check', {
        status: 'error',
        model: 'C:/private/model',
        providerId: 'sk-testcredential-1234',
        error: {
          code: 'E_NETWORK',
          message: 'private document through C:\\Users\\Test\\secret.md',
        },
        diagnostics: {
          modelProfileVersion: 'raw stack trace',
          parentJobId: '/host/cmd.exe',
          userInput: 'private document',
        },
      }),
    )
    await writeFile(join(directory, 'ignore.jsonl'), row('ignored'))
    const page = await readTracePage(directory, false, {})
    expect(page.records).toMatchObject([
      {
        requestId: 'secret-check',
        model: 'unknown',
        providerId: 'unknown',
        category: 'environment',
      },
    ])
    expect(JSON.stringify(page)).not.toMatch(/private|sk-test|secret\.md|stack|cmd\.exe/)
    await expect(
      readTracePage(directory, false, { path: '../config.json' } as never),
    ).rejects.toThrow()
    await expect(readTracePage(directory, false, { cursor: '../config.json' })).rejects.toThrow()
    await expect(readTracePage(directory, false, { limit: 101 })).rejects.toThrow()
    await expect(
      readTracePage(directory, false, {
        from: '2026-12-15T00:00:00.000Z',
        until: time,
      }),
    ).rejects.toThrow()
    expect(await readTracePage(join(directory, 'absent'), false, {})).toMatchObject({
      records: [],
      invalidLines: 0,
    })
  })

  it('classifies a synthetic context failure through writing, query and export', async () => {
    const directory = await folder()
    let enabled = true
    const writer = new TraceWriter({
      dir: directory,
      enabled: () => enabled,
      now: () => new Date(time),
    })
    const fixture = {
      version: 1 as const,
      requestId: 'synthetic-context',
      sessionId: 'fixture',
      origin: 'chat',
      model: 'local/small-model',
      providerId: 'fixture',
      startedAt: time,
      endedAt: time,
      durationMs: 500,
      status: 'error' as const,
      error: {
        code: 'E_CONTEXT_OVERFLOW',
        message:
          'sk-synthetic-123456789 cmd.exe D:/case/document.md PARAGRAPH_SENTINEL STACK_SENTINEL',
      },
      rounds: [],
      compactions: [],
      retries: [{ round: 0, kind: 'overflow' as const, reason: 'STACK_SENTINEL' }],
      diagnostics: { modelWindow: 128, modelFallback: true },
    }
    writer.write(fixture)
    await writer.close()
    enabled = false
    writer.write({ ...fixture, requestId: 'disabled' })
    await writer.close()
    const [file] = await readdir(directory)
    const stored = await readFile(join(directory, file!), 'utf8')
    const page = await readTracePage(directory, enabled, {})
    const exported = encodeTracePage(page)
    expect(JSON.parse(exported)).toMatchObject({
      enabled: false,
      records: [
        {
          version: 2,
          category: 'context',
          model: 'local/small-model',
          modelWindow: 128,
          modelFallback: true,
          retries: 1,
        },
      ],
    })
    expect(page.records).toHaveLength(1)
    expect(stored + exported).not.toMatch(
      /sk-synthetic|cmd\.exe|document\.md|PARAGRAPH_SENTINEL|STACK_SENTINEL|disabled/,
    )
  })
})
