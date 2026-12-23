import type { LlmImageInput } from '../llm/types.js'

/** 进程级图片内容的条数 / 字节双上限。 */
export const IMAGE_CACHE_MAX_ENTRIES = 64
export const IMAGE_CACHE_MAX_BYTES = 32 * 1024 * 1024

interface CacheEntry {
  image: LlmImageInput
  bytes: number
}

/** 估算一张已解码图片的字节数（base64 按 4 字符表示 3 字节）。 */
export function imageBytes(image: LlmImageInput): number {
  const padding = image.dataBase64.endsWith('==') ? 2 : image.dataBase64.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((image.dataBase64.length * 3) / 4) - padding)
}

/** Map 的迭代序即新旧顺序；命中和写入都移到尾部，超限时从最旧项淘汰。 */
export class ImageLruCache {
  private readonly entries = new Map<string, CacheEntry>()
  private totalBytes = 0

  constructor(
    readonly maxEntries = IMAGE_CACHE_MAX_ENTRIES,
    readonly maxBytes = IMAGE_CACHE_MAX_BYTES,
  ) {}

  get size(): number {
    return this.entries.size
  }

  get bytes(): number {
    return this.totalBytes
  }

  has(path: string): boolean {
    return this.entries.has(path)
  }

  get(path: string): LlmImageInput | undefined {
    const entry = this.entries.get(path)
    if (entry === undefined) return undefined
    this.entries.delete(path)
    this.entries.set(path, entry)
    return entry.image
  }

  /** 单张图超过总上限时拒绝入缓存；本轮仍可使用调用方手里的已解析内容。 */
  set(path: string, image: LlmImageInput): boolean {
    const bytes = imageBytes(image)
    if (bytes > this.maxBytes || this.maxEntries <= 0 || this.maxBytes <= 0) return false
    const previous = this.entries.get(path)
    if (previous !== undefined) {
      this.totalBytes -= previous.bytes
      this.entries.delete(path)
    }
    this.entries.set(path, { image, bytes })
    this.totalBytes += bytes
    this.evict()
    return this.entries.has(path)
  }

  clear(): void {
    this.entries.clear()
    this.totalBytes = 0
  }

  private evict(): void {
    while (this.entries.size > this.maxEntries || this.totalBytes > this.maxBytes) {
      const oldest = this.entries.entries().next().value as [string, CacheEntry] | undefined
      if (oldest === undefined) break
      this.entries.delete(oldest[0])
      this.totalBytes -= oldest[1].bytes
    }
  }
}
