import type { Logger } from '@aurora/shared'
import {
  SESSION_FILE_VERSION,
  type SessionMeta,
  type StoredAskRecord,
  type StoredMessage,
  type StoredToolCall,
} from './types.js'

export type SessionToolUpdates = Record<string, StoredToolCall[]>

export interface DecodedSessionLog {
  messages: StoredMessage[]
  meta: SessionMeta
  asks: StoredAskRecord[]
  toolUpdates: SessionToolUpdates
  lineCount: number
}

export interface SessionJsonlNormalizers {
  normalizeMeta(value: unknown): SessionMeta
  normalizeAsks(value: unknown): StoredAskRecord[]
  isStoredMessage(value: unknown): value is StoredMessage
  messageOf(error: unknown): string
}

function encodeJsonLine(value: unknown): string {
  return `${JSON.stringify(value)}\n`
}

export function countJsonlLines(content: string): number {
  return content.split('\n').filter((line) => line.trim() !== '').length
}

export function encodeMessageLine(message: StoredMessage): string {
  return encodeJsonLine({ type: 'message', message })
}

export function encodeMetaLine(
  meta: SessionMeta,
  asks: readonly StoredAskRecord[],
  toolUpdates: SessionToolUpdates,
): string {
  return encodeJsonLine({ type: 'meta', meta, asks, toolUpdates })
}

export function encodeCompactLog(
  sessionId: string,
  messages: readonly StoredMessage[],
  meta: SessionMeta,
  asks: readonly StoredAskRecord[],
  toolUpdates: SessionToolUpdates,
  reasons: readonly string[],
): string {
  const createdAt = messages[0]?.createdAt ?? new Date().toISOString()
  return (
    encodeJsonLine({
      type: 'header',
      version: SESSION_FILE_VERSION,
      sessionId,
      createdAt,
    }) +
    messages.map(encodeMessageLine).join('') +
    encodeMetaLine(meta, asks, toolUpdates) +
    encodeJsonLine({ type: 'compact', reasons, at: new Date().toISOString() })
  )
}

export function decodeSessionLog(
  sessionId: string,
  raw: string,
  logger: Logger,
  normalizers: SessionJsonlNormalizers,
): DecodedSessionLog | undefined {
  const lines = raw.split(/\r?\n/)
  const messages: StoredMessage[] = []
  const messageIndex = new Map<string, number>()
  let meta: SessionMeta = {}
  let asks: StoredAskRecord[] = []
  let toolUpdates: SessionToolUpdates = {}
  let headerSeen = false
  let lineCount = 0

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    if (line.trim() === '') continue
    lineCount += 1
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch (error) {
      const trailing =
        index === lines.length - 1 || lines.slice(index + 1).every((item) => item === '')
      logger.warn(trailing ? '会话日志末行不完整，已丢弃' : '会话日志含非法行，已跳过', {
        sessionId,
        line: index + 1,
        error: normalizers.messageOf(error),
      })
      continue
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      logger.warn('会话日志含非对象行，已跳过', { sessionId, line: index + 1 })
      continue
    }
    const record = parsed as Record<string, unknown>
    if (!headerSeen) {
      if (
        record['type'] !== 'header' ||
        record['version'] !== SESSION_FILE_VERSION ||
        record['sessionId'] !== sessionId
      ) {
        return undefined
      }
      headerSeen = true
      continue
    }
    switch (record['type']) {
      case 'message': {
        const message = record['message']
        if (!normalizers.isStoredMessage(message)) {
          logger.warn('会话日志含畸形 message 行，已跳过', { sessionId, line: index + 1 })
          break
        }
        const existing = messageIndex.get(message.id)
        if (existing === undefined) {
          messageIndex.set(message.id, messages.length)
          messages.push(message)
        } else {
          messages[existing] = message
        }
        break
      }
      case 'meta':
        meta = normalizers.normalizeMeta(record['meta'])
        asks = normalizers.normalizeAsks(record['asks'])
        toolUpdates = normalizeToolUpdates(record['toolUpdates'])
        break
      case 'compact':
        break
      case 'header':
        logger.warn('会话日志含重复 header，已忽略', { sessionId, line: index + 1 })
        break
      default:
        logger.warn('会话日志含未知行类型，已跳过', { sessionId, line: index + 1 })
    }
  }
  if (!headerSeen) return undefined
  for (const message of messages) {
    const updates = toolUpdates[message.id]
    if (updates !== undefined) message.toolCalls = updates.map((call) => ({ ...call }))
  }
  return { messages, meta, asks, toolUpdates, lineCount }
}

function normalizeToolUpdates(value: unknown): SessionToolUpdates {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const result: SessionToolUpdates = {}
  for (const [messageId, calls] of Object.entries(value)) {
    if (!Array.isArray(calls) || !calls.every(isStoredToolCall)) continue
    result[messageId] = calls.map((call) => ({ ...call }))
  }
  return result
}

function isStoredToolCall(value: unknown): value is StoredToolCall {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const call = value as Record<string, unknown>
  return (
    typeof call['id'] === 'string' &&
    typeof call['name'] === 'string' &&
    typeof call['arguments'] === 'string' &&
    (call['state'] === 'running' || call['state'] === 'success' || call['state'] === 'error')
  )
}

export function sameStoredJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}
