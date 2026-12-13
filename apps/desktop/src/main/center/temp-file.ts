/**
 * 临时文件收尾（Windows 坑）。
 *
 * `fs.rm` 撞上下面两种竞态都会「删不掉」：
 *
 * 1. 写流的 fd 还没关 → Windows 报 EBUSY / EPERM，删除失败；
 * 2. 写流的 `open()` 还没完成 → rm 看到「文件不存在」被 `force` 忽略，
 *    随后 open 完成、文件才出现 —— **半截文件留在盘上**。
 *
 * 第 2 种是真实踩过的坑：传输被中断（取消 / 超限 / 源流报错）时，
 * 报错往往比 `open()` 更快到达，于是「先删后建」，.part 残留。
 *
 * 所以口径是：**先等写流真正 close（fd 已释放），再删**；删本身也带重试。
 * 本文件不 import Electron，可直接被 vitest 加载。
 */
import { promises as fs } from 'node:fs'
import type { WriteStream } from 'node:fs'

/**
 * 等写流关闭（fd 释放）。已经关过就立即返回。
 *
 * 带超时兜底：万一 close 事件不来，也不能把传输卡死在收尾上。
 */
export function whenClosed(stream: WriteStream, timeoutMs = 5_000): Promise<void> {
  return new Promise((resolve) => {
    if (stream.closed) {
      resolve()
      return
    }
    const timer = setTimeout(() => resolve(), timeoutMs)
    timer.unref?.()
    stream.once('close', () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

/**
 * 删临时文件：等写流关掉再删，删本身带重试（Windows 的 EBUSY / EPERM）。
 *
 * 删除失败**不抛错** —— 清理失败不该把一次成功的传输变成失败；
 * 重试 + 先等 close 已经把实际发生过的失败覆盖掉了。
 */
export async function removeTempFile(path: string, stream?: WriteStream): Promise<void> {
  if (stream !== undefined) await whenClosed(stream)
  await fs.rm(path, { force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined)
}
