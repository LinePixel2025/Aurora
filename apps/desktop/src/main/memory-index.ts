const words = new Intl.Segmenter('zh-CN', { granularity: 'word' })
const ignore = new Set([
  '打开',
  '用户',
  '查看',
  '使用',
  '文件',
  '今天',
  '昨天',
  '文档',
  '当前',
  '进行',
  '正在',
  '需要',
  '请问',
  'docx',
  'xlsx',
  'pptx',
  'pdf',
  'txt',
  'md',
])

export function memoryKeywords(text: string) {
  const terms = new Set<string>()
  const normalized = text
    .slice(0, 2048)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[_.\-/\\]+/g, ' ')
  for (const { segment, isWordLike } of words.segment(normalized)) {
    if (
      !isWordLike ||
      segment.length < 2 ||
      segment.length > 48 ||
      ignore.has(segment) ||
      /^\d+$/.test(segment)
    )
      continue
    terms.add(segment)
    if (terms.size >= 40) break
  }
  return [...terms]
}

export function memoryScore(terms: readonly string[] | undefined, query: ReadonlySet<string>) {
  if (!Array.isArray(terms) || !query.size) return 0
  let score = 0
  for (const word of terms) if (query.has(word)) score += Math.min(word.length, 6)
  return score
}

export function memoryKey(text: string) {
  return text.trim().replace(/\s+/g, ' ').replace(/。$/, '')
}
