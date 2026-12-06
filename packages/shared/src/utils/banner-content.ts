/**
 * 流光提醒的**内容切分与分页时长**（docs/07 §2.2.3，2026-12）。
 *
 * 纯函数、无 DOM / Node 依赖：主进程（兜底定时器）与渲染层（分页 / 文字浮现）
 * 必须用**同一份公式**，否则会出现「卡片还在翻页、主进程已把窗口收掉」的漂移。
 */

/** 每页最短停留（分页后的总时长下限来源） */
export const BANNER_PAGE_HOLD_MS = 2800
/** 分页上限：再长就该拆成多条提醒（正文上限 800 字也刚好落在 6–8 页） */
export const BANNER_PAGE_MAX = 8
/** 标题 token 上限：超过就回退整段淡入（token 太多阶梯会拖成「打字机」） */
export const BANNER_TITLE_TOKEN_MAX = 48

export function clampBannerPageCount(pages: number): number {
  if (!Number.isFinite(pages)) return 1
  return Math.min(BANNER_PAGE_MAX, Math.max(1, Math.floor(pages)))
}

/**
 * 分页后的生效停留时长：`durationMs` 语义是**下限**，
 * 每多一页至少多 `BANNER_PAGE_HOLD_MS`，总长不超过 `maxMs`（与服务的 30s 上限一致）。
 * 单页不延长（用户把停留时长设成 2s 时不该被悄悄改成 2.8s）。
 */
export function bannerEffectiveDurationMs(
  durationMs: number,
  pages: number,
  maxMs = 30_000,
): number {
  const base = Number.isFinite(durationMs)
    ? Math.max(0, Math.round(durationMs))
    : BANNER_PAGE_HOLD_MS
  const pageCount = clampBannerPageCount(pages)
  if (pageCount <= 1) return Math.min(maxMs, base)
  return Math.min(maxMs, Math.max(base, pageCount * BANNER_PAGE_HOLD_MS))
}

/** 每页停留：总时长按页均摊，但每页不低于 `BANNER_PAGE_HOLD_MS`。 */
export function bannerPageHoldMs(effectiveMs: number, pages: number): number {
  const pageCount = clampBannerPageCount(pages)
  const effective = Number.isFinite(effectiveMs) ? Math.max(0, Math.round(effectiveMs)) : 0
  return Math.max(BANNER_PAGE_HOLD_MS, Math.ceil(effective / pageCount))
}

const CJK_CODE_POINT = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/

interface SegmenterLike {
  segment(input: string): Iterable<{ segment: string }>
}

function createWordSegmenter(): SegmenterLike | undefined {
  const ctor = (
    Intl as unknown as {
      Segmenter?: new (locale: string, options: { granularity: 'word' }) => SegmenterLike
    }
  ).Segmenter
  if (ctor === undefined) return undefined
  try {
    return new ctor('zh', { granularity: 'word' })
  } catch {
    return undefined
  }
}

/**
 * 把一段文本切成「字 / 词」原子：CJK 逐字、拉丁按词、标点单字；空白附到前一个原子末尾
 * （token 用 inline-block 渲染，空白必须带在 token 里，否则词与词会粘连）。
 */
function atomize(text: string): string[] {
  const tokens: string[] = []
  const parts = text.split(/(\s+)/)
  for (const part of parts) {
    if (part === '') continue
    if (/^\s+$/.test(part)) {
      if (tokens.length > 0) tokens[tokens.length - 1] += ' '
      continue
    }
    let word = ''
    const flush = (): void => {
      if (word !== '') {
        tokens.push(word)
        word = ''
      }
    }
    for (const char of part) {
      if (CJK_CODE_POINT.test(char)) {
        flush()
        tokens.push(char)
        continue
      }
      if (/[A-Za-z0-9]/.test(char)) {
        word += char
        continue
      }
      // 标点 / 符号：单字原子
      flush()
      tokens.push(char)
    }
    flush()
  }
  return tokens
}

/** 标题 token：超上限时回退为整段一个 token（渲染层据此退化为整段淡入）。 */
export function tokenizeBannerTitle(text: string): string[] {
  const trimmed = text.trim()
  if (trimmed === '') return []
  const tokens = atomize(trimmed)
  if (tokens.length === 0) return [trimmed]
  if (tokens.length > BANNER_TITLE_TOKEN_MAX) return [trimmed]
  return tokens
}

/** 正文 token：优先按词（Intl.Segmenter），不可用时按原子切分。 */
export function tokenizeBannerBody(text: string): string[] {
  if (text.trim() === '') return []
  const segmenter = createWordSegmenter()
  if (segmenter !== undefined) {
    const tokens: string[] = []
    for (const part of segmenter.segment(text)) {
      const segment = part.segment
      if (segment === '') continue
      if (segment.trim() === '') {
        if (tokens.length > 0) tokens[tokens.length - 1] += segment
        else tokens.push(segment)
        continue
      }
      tokens.push(segment)
    }
    if (tokens.length > 0) return tokens
  }
  return atomize(text)
}

/**
 * 按句切分（供分页累积）：句末标点后断开；空白折叠成单空格（与服务侧 clampText 同口径）。
 * 返回的句子按原文顺序拼接后只差被折叠的空白，不丢字。
 */
export function splitBannerSentences(text: string): string[] {
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (normalized === '') return []
  const sentences: string[] = []
  let buffer = ''
  const flush = (): void => {
    const sentence = buffer.trim()
    buffer = ''
    if (sentence !== '') sentences.push(sentence)
  }
  for (const char of normalized) {
    buffer += char
    if ('。！？；!?;'.includes(char)) flush()
  }
  flush()
  return sentences
}
