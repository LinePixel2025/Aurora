import { createReadStream } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { AgentTraceRecord } from '@aurora/agent-core'
import type {
  TracePageRequest,
  TracePageView,
  TraceRecordView,
  TraceStatusView,
} from '@aurora/shared'
import {
  TRACE_FILE_PATTERN,
  TRACE_RETENTION_FILES,
  traceDiagnostics,
  traceErrorCode,
  traceIdentifier,
  traceModel,
} from './trace.js'

const MAX_FILE_BYTES = 16 * 1024 * 1024
const MAX_PAGE_RECORDS = 100
const MAX_RANGE_MS = 7 * 86_400_000
const ROW_ID = /^\d{4}-\d{2}-\d{2}:\d{1,9}$/
const STATUSES = new Set<TraceStatusView>(['done', 'paused', 'aborted', 'error'])

function timestamp(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value) || value.length > 40)
    return undefined
  const time = Date.parse(value)
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined
}

function nonnegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function traceCategory(record: AgentTraceRecord): TraceRecordView['category'] {
  if (record.status === 'done') return undefined
  if (record.status === 'aborted') return 'cancelled'
  if (record.pendingReason === 'verification') return 'verification'
  if (record.pendingReason === 'needs-reconcile') return 'recovery'
  if (record.pendingReason === 'max-rounds' || record.pendingReason === 'budget') return 'context'
  const code = traceErrorCode(record.error?.code)
  if (code === 'E_ABORTED') return 'cancelled'
  if (code === 'E_AUTH') return 'permission'
  if (code === 'E_CONTEXT_OVERFLOW' || code === 'E_BUDGET') return 'context'
  if (code === 'E_NO_MODEL' || code === 'E_NETWORK' || code === 'E_TIMEOUT') return 'environment'
  if (code !== 'E_UNKNOWN') return 'model'
  return 'unknown'
}

function decoded(line: string, id: string): TraceRecordView | undefined {
  try {
    const record = JSON.parse(line) as AgentTraceRecord
    if (!record || (record.version !== 1 && record.version !== 2) || !STATUSES.has(record.status))
      return undefined
    const endedAt = timestamp(record.endedAt)
    const durationMs = nonnegative(record.durationMs)
    if (!endedAt || durationMs === undefined || !Array.isArray(record.rounds)) return undefined
    const latestContext = Array.isArray(record.context) ? record.context.at(-1) : undefined
    const contextParts = latestContext
      ? [
          latestContext.fixedTokens,
          latestContext.historyTokens,
          latestContext.toolTokens,
          latestContext.memoryTokens,
        ]
      : []
    const contextTokens =
      contextParts.length && contextParts.every((value) => nonnegative(value) !== undefined)
        ? contextParts.reduce((total, value) => total + value, 0)
        : undefined
    const failedTools = record.rounds.reduce(
      (total, round) =>
        total +
        (Array.isArray(round?.toolCalls)
          ? round.toolCalls.filter((call) => call?.isError === true).length
          : 0),
      0,
    )
    const category = traceCategory(record)
    return {
      id,
      version: record.version,
      endedAt,
      durationMs,
      status: record.status,
      requestId: traceIdentifier(record.requestId),
      sessionId: traceIdentifier(record.sessionId),
      source: traceIdentifier(record.origin, 80),
      model: traceModel(record.model),
      providerId: traceIdentifier(record.providerId),
      ...(category === undefined ? {} : { category }),
      ...(contextTokens === undefined ? {} : { contextTokens }),
      rounds: record.rounds.length,
      failedTools,
      compactions: Array.isArray(record.compactions) ? record.compactions.length : 0,
      retries: Array.isArray(record.retries) ? record.retries.length : 0,
      ...traceDiagnostics(record.diagnostics),
    }
  } catch {
    return undefined
  }
}

function sortKey({ id, endedAt }: Pick<TraceRecordView, 'id' | 'endedAt'>): string {
  const split = id.lastIndexOf(':')
  return `${endedAt}|${id.slice(0, split + 1)}${id.slice(split + 1).padStart(9, '0')}`
}

function cursorKey(cursor: unknown): string | undefined {
  if (typeof cursor !== 'string' || cursor.length > 48) return undefined
  const [endedAt, id, extra] = cursor.split('|')
  if (!endedAt || !id || extra !== undefined || timestamp(endedAt) !== endedAt || !ROW_ID.test(id))
    return undefined
  return sortKey({ endedAt, id })
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
}

/** Queries a fixed directory and returns only the data used by the local diagnosis view. */
export async function readTracePage(
  directory: string,
  enabled: boolean,
  request: TracePageRequest,
): Promise<TracePageView> {
  if (
    !request ||
    typeof request !== 'object' ||
    Array.isArray(request) ||
    Object.keys(request).some(
      (key) => !['limit', 'cursor', 'from', 'until', 'status'].includes(key),
    )
  )
    throw new Error('诊断查询参数无效。')
  const limit = request.limit ?? 25
  const after = request.cursor === undefined ? undefined : cursorKey(request.cursor)
  const from = request.from === undefined ? undefined : timestamp(request.from)
  const until = request.until === undefined ? undefined : timestamp(request.until)
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > MAX_PAGE_RECORDS ||
    (request.cursor !== undefined && !after) ||
    (request.from !== undefined && !from) ||
    (request.until !== undefined && !until) ||
    (from && until && (from > until || Date.parse(until) - Date.parse(from) > MAX_RANGE_MS)) ||
    (request.status !== undefined && !STATUSES.has(request.status))
  )
    throw new Error('诊断查询范围或游标无效。')

  const result: TracePageView = { enabled, records: [], invalidLines: 0, skippedFiles: 0 }
  const info = await lstat(directory).catch((error: unknown) => {
    if (!isMissing(error)) throw error
    return undefined
  })
  if (!info?.isDirectory()) return result
  const files = (await readdir(directory))
    .filter((name) => TRACE_FILE_PATTERN.test(name))
    .sort()
    .slice(-TRACE_RETENTION_FILES)
  const page: Array<{ key: string; row: TraceRecordView }> = []
  for (const file of files) {
    const path = join(directory, file)
    const fileInfo = await lstat(path).catch((error: unknown) => {
      if (!isMissing(error)) throw error
      return undefined
    })
    if (!fileInfo?.isFile() || fileInfo.size > MAX_FILE_BYTES) {
      result.skippedFiles++
      continue
    }
    if (fileInfo.size === 0) continue
    const lines = createInterface({
      input: createReadStream(path, { encoding: 'utf8', end: fileInfo.size - 1 }),
      crlfDelay: Infinity,
    })
    let number = 0
    try {
      for await (const line of lines) {
        number++
        if (!line.trim()) continue
        const row = decoded(line, `${file.slice(6, 16)}:${number}`)
        if (!row) {
          result.invalidLines++
          continue
        }
        const key = sortKey(row)
        if (
          (after && key >= after) ||
          (from && row.endedAt < from) ||
          (until && row.endedAt > until) ||
          (request.status && row.status !== request.status)
        )
          continue
        const at = page.findIndex((entry) => key > entry.key)
        if (at === -1 && page.length > limit) continue
        page.splice(at === -1 ? page.length : at, 0, { key, row })
        if (page.length > limit + 1) page.pop()
      }
    } catch (error) {
      if (!isMissing(error)) throw error
      result.skippedFiles++
    } finally {
      lines.close()
    }
  }
  result.records = page.slice(0, limit).map(({ row }) => row)
  const last = result.records.at(-1)
  if (page.length > limit && last) result.nextCursor = `${last.endedAt}|${last.id}`
  return result
}

export function encodeTracePage({ nextCursor: _cursor, ...page }: TracePageView): string {
  return JSON.stringify(page, null, 2) + '\n'
}
