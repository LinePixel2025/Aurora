/**
 * 流光提醒卡片的**分页量测**（docs/07 §2.2.3，2026-12）。
 *
 * 为什么在渲染层量：单页能看到几行走真实排版（中英混排、字体回退），
 * 主进程按字符数估算必然偏大 / 偏小。这里用一个与正文同宽、同字号的隐藏量测元素
 * 逐句试排：放不下就换页；单句超页按词原子继续切。
 *
 * 纯 DOM 工具（不 import Vue），便于在组件外复用与阅读。
 */
import { BANNER_PAGE_MAX, splitBannerSentences, tokenizeBannerBody } from '@aurora/shared/browser'

export interface BannerPaginationResult {
  /** 每页正文（已 trim；句子之间以单空格连接） */
  pages: string[]
  /** 是否因为超过页数上限而截断了剩余内容（末页会补「…」） */
  truncated: boolean
}

export interface BannerPaginationOptions {
  text: string
  /** 隐藏量测元素：调用方保证它与正文同宽（已设好 width）、同字号 / 行高 */
  measurer: HTMLElement
  /** 单页最大像素高度（行数 × 行高） */
  maxHeight: number
  /** 页数上限（缺省 8；主进程用同一常量） */
  maxPages?: number
}

/** 按整句 / 词原子把正文切成页；超出页数上限时末页补「…」。 */
export function paginateBannerText(options: BannerPaginationOptions): BannerPaginationResult {
  const { text, measurer, maxHeight } = options
  const maxPages = Math.max(1, options.maxPages ?? BANNER_PAGE_MAX)
  const sentences = splitBannerSentences(text)
  if (sentences.length === 0) return { pages: [], truncated: false }

  const pages: string[] = []
  let current = ''
  let truncated = false

  const fits = (candidate: string): boolean => {
    measurer.textContent = candidate
    return measurer.scrollHeight <= maxHeight
  }
  const pushPage = (): void => {
    const value = current.trim()
    if (value !== '') pages.push(value)
    current = ''
  }

  const appendSentence = (sentence: string): void => {
    if (pages.length >= maxPages) {
      truncated = true
      return
    }
    const joined = current === '' ? sentence : `${current} ${sentence}`
    if (fits(joined)) {
      current = joined
      return
    }
    pushPage()
    if (pages.length >= maxPages) {
      truncated = true
      return
    }
    if (fits(sentence)) {
      current = sentence
      return
    }
    // 单句超页：按词原子贪心切
    let part = ''
    for (const atom of tokenizeBannerBody(sentence)) {
      const candidate = part + atom
      if (fits(candidate)) {
        part = candidate
        continue
      }
      if (part.trim() === '') {
        // 单个原子就超页（极长 URL / 无空格串）：吞下它，视觉上交给行裁切兜底
        part = candidate
        continue
      }
      current = part
      pushPage()
      part = atom
      if (pages.length >= maxPages) {
        truncated = true
        break
      }
    }
    if (part.trim() !== '') current = part
  }

  for (const sentence of sentences) {
    if (truncated) break
    appendSentence(sentence)
  }
  if (!truncated) pushPage()
  if (pages.length === 0) pages.push(text.trim())

  const limited = pages.slice(0, maxPages)
  if (pages.length > limited.length) truncated = true
  if (truncated) {
    let last = limited[limited.length - 1] ?? ''
    let withMarker = `${last}…`
    while (withMarker !== '…' && !fits(withMarker)) {
      const atoms = tokenizeBannerBody(last)
      if (atoms.length <= 1) {
        withMarker = '…'
        break
      }
      atoms.pop()
      last = atoms.join('').trim()
      withMarker = last === '' ? '…' : `${last}…`
    }
    limited[limited.length - 1] = withMarker
  }
  measurer.textContent = ''
  return { pages: limited, truncated }
}
