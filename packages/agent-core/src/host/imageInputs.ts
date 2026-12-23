import type { Logger } from '@aurora/shared'
import type { LlmImageInput } from '../llm/types.js'
import type { StoredMessage } from '../session/types.js'
import type { ImageLruCache } from './imageCache.js'

export type LoadImageInputs = (
  paths: readonly string[],
) => Promise<readonly { path: string; image?: LlmImageInput }[]>

/** 历史里出现过的图片路径；只接受字符串，畸形磁盘值在这里滤掉。 */
export function collectImagePaths(history: readonly StoredMessage[]): string[] {
  const paths: string[] = []
  for (const message of history) {
    if (!Array.isArray(message.images)) continue
    for (const path of message.images) {
      if (typeof path === 'string' && path !== '') paths.push(path)
    }
  }
  return paths
}

/**
 * 把未命中的路径读进 LRU，同时返回本轮使用的独立快照；因此淘汰不会拿走当前请求已经读好的图。
 * 读取失败只 warn 并按未读取降级，不缓存失败项。
 */
export async function primeImageCache(
  paths: readonly string[],
  loadImages: LoadImageInputs,
  cache: ImageLruCache,
  logger: Logger,
): Promise<Map<string, LlmImageInput>> {
  const current = new Map<string, LlmImageInput>()
  const unique = [...new Set(paths)].filter((path) => path !== '')
  for (const path of unique) {
    const cached = cache.get(path)
    if (cached !== undefined) current.set(path, cached)
  }
  const missing = unique.filter((path) => !current.has(path))
  if (missing.length === 0) return current
  try {
    const loaded = await loadImages(missing)
    for (const item of loaded) {
      if (item.image === undefined) {
        logger.warn('图片附件读取失败，本轮按未读取处理', { path: item.path })
        continue
      }
      current.set(item.path, item.image)
      cache.set(item.path, item.image)
    }
  } catch (error) {
    logger.warn('图片附件读取失败，本轮按未读取处理', {
      error: error instanceof Error ? error.message : String(error),
    })
  }
  return current
}
