import { describe, expect, it } from 'vitest'
import {
  BANNER_PAGE_HOLD_MS,
  BANNER_PAGE_MAX,
  BANNER_TITLE_TOKEN_MAX,
  bannerEffectiveDurationMs,
  bannerPageHoldMs,
  clampBannerPageCount,
  splitBannerSentences,
  tokenizeBannerBody,
  tokenizeBannerTitle,
} from './banner-content.js'

describe('clampBannerPageCount', () => {
  it('钳到 1–8 的整数', () => {
    expect(clampBannerPageCount(0)).toBe(1)
    expect(clampBannerPageCount(3)).toBe(3)
    expect(clampBannerPageCount(2.9)).toBe(2)
    expect(clampBannerPageCount(99)).toBe(BANNER_PAGE_MAX)
    expect(clampBannerPageCount(Number.NaN)).toBe(1)
  })
})

describe('bannerEffectiveDurationMs', () => {
  it('单页不延长（用户设 2s 就按 2s）', () => {
    expect(bannerEffectiveDurationMs(2000, 1)).toBe(2000)
    expect(bannerEffectiveDurationMs(6000, 1)).toBe(6000)
  })

  it('多页按每页 2800ms 延长，且不超过 30s 上限', () => {
    expect(bannerEffectiveDurationMs(6000, 3)).toBe(3 * BANNER_PAGE_HOLD_MS)
    expect(bannerEffectiveDurationMs(30_000, 3)).toBe(30_000)
    expect(bannerEffectiveDurationMs(6000, 8)).toBe(8 * BANNER_PAGE_HOLD_MS)
    // 页数超上限按 8 页算
    expect(bannerEffectiveDurationMs(6000, 100)).toBe(8 * BANNER_PAGE_HOLD_MS)
  })

  it('非法输入按保守值处理', () => {
    expect(bannerEffectiveDurationMs(Number.NaN, 2)).toBe(2 * BANNER_PAGE_HOLD_MS)
  })
})

describe('bannerPageHoldMs', () => {
  it('均摊但不低于每页下限', () => {
    expect(bannerPageHoldMs(3 * BANNER_PAGE_HOLD_MS, 3)).toBe(BANNER_PAGE_HOLD_MS)
    expect(bannerPageHoldMs(30_000, 3)).toBe(10_000)
    expect(bannerPageHoldMs(22400, 8)).toBe(BANNER_PAGE_HOLD_MS)
    expect(bannerPageHoldMs(6000, 1)).toBe(6000)
  })
})

describe('tokenizeBannerTitle', () => {
  it('CJK 逐字、拉丁按词，空白保真且拼回原文', () => {
    const text = 'Aurora 更新说明 v2'
    const tokens = tokenizeBannerTitle(text)
    expect(tokens.length).toBeGreaterThan(4)
    expect(tokens.join('')).toBe(text)
    expect(tokens[0]).toBe('Aurora ')
  })

  it('超过 token 上限时回退成整段一个 token', () => {
    const text = '很'.repeat(BANNER_TITLE_TOKEN_MAX + 1)
    expect(tokenizeBannerTitle(text)).toEqual([text])
  })

  it('空白标题返回空数组', () => {
    expect(tokenizeBannerTitle('   ')).toEqual([])
  })
})

describe('tokenizeBannerBody', () => {
  it('分词后拼回原文（空白不丢）', () => {
    const text = '《高数错题整理.docx》已归档到「数学 / 错题本」，共处理 3 个文件。'
    const tokens = tokenizeBannerBody(text)
    expect(tokens.length).toBeGreaterThan(3)
    expect(tokens.join('')).toBe(text)
  })
})

describe('splitBannerSentences', () => {
  it('句末标点处断开，空白折叠成单空格', () => {
    expect(splitBannerSentences('第一句。第二句！  第三句')).toEqual([
      '第一句。',
      '第二句！',
      '第三句',
    ])
  })

  it('空文本返回空数组', () => {
    expect(splitBannerSentences('  ')).toEqual([])
  })
})
