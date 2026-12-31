/**
 * 持久进程有界字节环形缓冲与增量游标读取（T06.3，docs/06「持久进程输出环形缓冲与增量游标」）。
 *
 * 纯逻辑、无 Node OS / Electron 依赖（仅用 `Uint8Array` / `TextDecoder`）：
 * - 固定容量预分配缓冲，常驻字节内存恒 ≤ `capacityBytes`（默认 256 KiB）；
 * - 游标是绝对字节偏移；过期游标显式报告丢失区间与 `lostBytes`，非法游标抛 `E_PROCESS_CURSOR`；
 * - 只解码完整多字节前缀，不完整的 UTF-8 尾字节留在缓冲里等下次补齐，绝不产生半字乱码；
 * - 输出视为不可信数据：剥离 ANSI 控制序列、折叠 `\r` 覆盖行并脱敏常见秘密键值。
 */

export const DEFAULT_PROCESS_BUFFER_BYTES = 256 * 1024
export const MAX_PROCESS_READ_BYTES = 16 * 1024

export interface ProcessBufferOptions {
  capacityBytes?: number
  maxReadBytes?: number
}

export interface ProcessBufferReadOptions {
  /** 绝对字节游标；省略时从当前最早保留字节读起。 */
  cursor?: number
  maxBytes?: number
  /** 进程已退出且调用方读完最后字节时置 true，允许残缺尾字节以替换字符收尾。 */
  flush?: boolean
}

export interface ProcessBufferReadResult {
  text: string
  /** 下次增量读取应传入的绝对字节游标。 */
  nextCursor: number
  /** 本次消费的字节数（不含被覆盖丢弃的字节）。 */
  rawBytes: number
  /** 当前缓冲最早保留字节的绝对偏移。 */
  oldestByte: number
  /** 累计写入字节总数（绝对末尾偏移）。 */
  newestByte: number
  /** 因环形覆盖而在本次读取前已丢失的字节数。 */
  lostBytes: number
  /** 自进程启动以来被覆盖丢弃的累计字节数。 */
  droppedTotal: number
  truncated: boolean
  eof: boolean
}

const ESC = String.fromCharCode(0x1b)
// CSI / OSC（BEL 或 ST 结尾）/ 其它单字符 ESC 序列
const ANSI_PATTERN = new RegExp(
  `${ESC}\\][^${String.fromCharCode(7, 9, 27)}]*(?:${String.fromCharCode(7)}|${ESC}\\\\)?` +
    `|${ESC}\\[[0-?]*[ -/]*[@-~]|${ESC}[@-_]`,
  'g',
)
const CONTROL_PATTERN = new RegExp(
  `[${String.fromCharCode(0)}-${String.fromCharCode(8)}${String.fromCharCode(11)}` +
    `${String.fromCharCode(12)}${String.fromCharCode(14)}-${String.fromCharCode(31)}${String.fromCharCode(127)}]`,
  'g',
)
const SECRET_ASSIGNMENT_PATTERN =
  /\b(password|passwd|pwd|token|api[_-]?key|apikey|secret|authorization)\b(\s*[:=]\s*)(?:Bearer\s+[^\s"']+|"[^"]*"|'[^']*'|[^\s"']+)/gi
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/g

export function sanitizeProcessText(raw: string): string {
  const withoutAnsi = raw.replace(ANSI_PATTERN, '').replace(/\r\n/g, '\n')
  const collapsedLines = withoutAnsi.split('\n').map((line) => {
    const cr = line.lastIndexOf('\r')
    return cr >= 0 ? line.slice(cr + 1) : line
  })
  return collapsedLines
    .join('\n')
    .replace(CONTROL_PATTERN, '')
    .replace(BEARER_PATTERN, 'Bearer ***')
    .replace(SECRET_ASSIGNMENT_PATTERN, '$1$2***')
}

/** 判断最近输出尾部是否处于密码 / 口令 / 令牌输入提示（提示通常无换行、停在冒号后等待输入）。 */
export function isPasswordPromptTail(rawOrSanitized: string): boolean {
  const tail = sanitizeProcessText(rawOrSanitized).slice(-600)
  const lastLine = tail.slice(tail.lastIndexOf('\n') + 1).trimEnd()
  if (lastLine.length === 0 || lastLine.length > 200) return false
  return /(?:password|passphrase|passcode|token|passcode|pin|密码|口令|令牌|密钥)\s*[:：]\s*$/i.test(
    lastLine,
  )
}

/**
 * 在 `bytes` 前 `limit` 字节内找到可完整解码的 UTF-8 字节长度。
 * 不完整尾序列不消费（除非 `flush`）；若 `limit` 小于首个完整字符长度，则最多向后多看 3 字节
 * 找到该完整字符结尾，保证调用方总能推进游标而不死循环。
 */
function completeUtf8Length(bytes: Uint8Array, limit: number, flush: boolean): number {
  if (limit <= 0) return 0
  const safeLimit = Math.min(limit, bytes.length)
  // 检查末尾最多 3 字节是否有未完成的多字节序列
  let completeEnd = safeLimit
  const startCheck = Math.max(0, safeLimit - 3)
  for (let i = safeLimit - 1; i >= startCheck; i--) {
    const b = bytes[i]!
    if ((b & 0x80) === 0) {
      completeEnd = i + 1
      break
    }
    if ((b & 0xc0) === 0x80) continue // 续字节，继续往前找首字节
    // b 是首字节，推算期望长度
    const expected = b >= 0xf0 && b <= 0xf4 ? 4 : b >= 0xe0 ? 3 : b >= 0xc2 ? 2 : 1
    completeEnd = safeLimit - i < expected ? i : safeLimit
    break
  }
  if (completeEnd === safeLimit) return completeEnd
  if (flush && completeEnd < bytes.length) return bytes.length
  if (completeEnd > 0) return completeEnd
  // completeEnd === 0：前 limit 字节全是一个字符的前缀，向后补齐该字符
  const first = bytes[0]!
  const needed = first >= 0xf0 ? 4 : first >= 0xe0 ? 3 : first >= 0xc2 ? 2 : 1
  return Math.min(needed, bytes.length)
}

export class ProcessByteBuffer {
  private readonly ring: Uint8Array
  private readonly capacity: number
  private readonly maxRead: number
  private written = 0

  constructor(options: ProcessBufferOptions = {}) {
    this.capacity = Math.max(1, Math.floor(options.capacityBytes ?? DEFAULT_PROCESS_BUFFER_BYTES))
    this.maxRead = Math.max(1, Math.floor(options.maxReadBytes ?? MAX_PROCESS_READ_BYTES))
    this.ring = new Uint8Array(this.capacity)
  }

  get oldestByte(): number {
    return Math.max(0, this.written - this.capacity)
  }

  get newestByte(): number {
    return this.written
  }

  get capacityBytes(): number {
    return this.capacity
  }

  get bufferedBytes(): number {
    return this.written - this.oldestByte
  }

  append(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return
    const from = this.written
    this.written += chunk.byteLength
    if (chunk.byteLength >= this.capacity) {
      const tail = chunk.subarray(chunk.byteLength - this.capacity)
      this.ring.set(tail, 0)
      return
    }
    const startPos = from % this.capacity
    const firstLen = Math.min(chunk.byteLength, this.capacity - startPos)
    this.ring.set(chunk.subarray(0, firstLen), startPos)
    if (firstLen < chunk.byteLength) {
      this.ring.set(chunk.subarray(firstLen), 0)
    }
  }

  private copyRange(start: number, length: number): Uint8Array {
    const out = new Uint8Array(length)
    const pos = start % this.capacity
    const first = Math.min(length, this.capacity - pos)
    out.set(this.ring.subarray(pos, pos + first), 0)
    if (first < length) out.set(this.ring.subarray(0, length - first), first)
    return out
  }

  read(options: ProcessBufferReadOptions = {}): ProcessBufferReadResult {
    const cursor = options.cursor
    if (
      cursor !== undefined &&
      (!Number.isInteger(cursor) || cursor < 0 || cursor > this.written)
    ) {
      throw new Error('E_PROCESS_CURSOR')
    }
    const startCursor = cursor ?? this.oldestByte
    const oldest = this.oldestByte
    const lostBytes = startCursor < oldest ? oldest - startCursor : 0
    const effectiveStart = Math.max(startCursor, oldest)
    const available = this.written - effectiveStart
    const requestedMax =
      options.maxBytes !== undefined && Number.isFinite(options.maxBytes)
        ? Math.max(1, Math.floor(options.maxBytes))
        : this.maxRead
    const budget = Math.min(this.maxRead, requestedMax)
    const want = Math.min(available, budget)
    // 多取最多 4 字节仅供字符边界判断；decoded slice 严格按消费字节数截取
    const scanLen = Math.min(available, want + 4)
    const slice = this.copyRange(effectiveStart, scanLen)
    // 若起点恰好落在环形覆盖截断的多字节字符中间（首字节是 UTF-8 续字节），跳到下一个首字节
    let skip = 0
    if (effectiveStart > 0) {
      while (skip < 3 && skip < slice.length && (slice[skip]! & 0xc0) === 0x80) skip++
    }
    const flush = options.flush === true && want === available
    const textBudget = Math.max(0, want - skip)
    let consumed =
      textBudget === 0 ? 0 : completeUtf8Length(slice.subarray(skip), textBudget, flush)
    if (consumed === 0 && textBudget > 0)
      consumed = Math.min(slice.length - skip, Math.max(1, slice[skip]! < 0x80 ? 1 : 4))
    const raw = slice.subarray(skip, skip + consumed)
    const text = sanitizeProcessText(new TextDecoder('utf-8').decode(raw))
    const nextCursor = effectiveStart + skip + consumed
    return {
      text,
      nextCursor,
      rawBytes: skip + consumed,
      oldestByte: oldest,
      newestByte: this.written,
      lostBytes,
      droppedTotal: oldest,
      truncated: lostBytes > 0 || nextCursor < this.written,
      eof: nextCursor >= this.written,
    }
  }

  /** 尾部摘要（不推进任何游标，不修改读取位置）。 */
  tailSummary(maxChars = 240): string {
    const length = Math.min(this.bufferedBytes, 4096)
    if (length === 0) return ''
    const slice = this.copyRange(this.written - length, length)
    const cleaned = sanitizeProcessText(new TextDecoder('utf-8').decode(slice))
      .replace(/\s+/g, ' ')
      .trim()
    return cleaned.length <= maxChars ? cleaned : `…${cleaned.slice(-(maxChars - 1))}`
  }
}
