/**
 * 会话批量操作共享逻辑单测（docs/07 §2.3 / docs/08 §7）。
 *
 * 守护三件事：逐个调用既有 IPC（顺序 / 入参）、单项失败不阻断其余项并如实回报、
 * 文案区分全成功 / 部分失败 / 全失败（调用方据此决定是否退出批量模式）。
 */
import { describe, expect, it, vi } from 'vitest'
import type { Result } from '@aurora/shared'
import {
  archiveSessionsBatch,
  deleteSessionsBatch,
  summarizeSessionBatchOutcome,
  type SessionBatchApi,
} from './sessionBatch.js'

function apiWith(overrides: Partial<SessionBatchApi>): SessionBatchApi {
  return {
    archiveSession: vi.fn(async () => ({ ok: true, value: { archived: true } }) as Result<unknown>),
    deleteSession: vi.fn(async () => ({ ok: true, value: true }) as Result<unknown>),
    ...overrides,
  }
}

describe('archiveSessionsBatch', () => {
  it('逐个调用 chat:archiveSession（保持顺序与目标状态），去重 id', async () => {
    const calls: Array<{ sessionId: string; archived: boolean }> = []
    const api = apiWith({
      archiveSession: vi.fn(async (request) => {
        calls.push(request)
        return { ok: true, value: { archived: request.archived } } as Result<unknown>
      }),
    })
    const outcome = await archiveSessionsBatch(['a', 'b', 'a'], true, api)
    expect(calls).toEqual([
      { sessionId: 'a', archived: true },
      { sessionId: 'b', archived: true },
    ])
    expect(outcome).toEqual({ succeeded: ['a', 'b'], failed: [] })
  })

  it('取消归档传 archived=false', async () => {
    const api = apiWith({})
    await archiveSessionsBatch(['x'], false, api)
    expect(api.archiveSession).toHaveBeenCalledWith({ sessionId: 'x', archived: false })
  })

  it('单项失败（Result 失败 / 抛错）不阻断其余项，失败项带原因', async () => {
    const api = apiWith({
      archiveSession: vi.fn(async (request): Promise<Result<unknown>> => {
        if (request.sessionId === 'bad') {
          return { ok: false, code: 'E_UNKNOWN', message: '写盘失败' }
        }
        if (request.sessionId === 'boom') throw new Error('IPC 断了')
        return { ok: true, value: { archived: true } }
      }),
    })
    const outcome = await archiveSessionsBatch(['a', 'bad', 'boom', 'c'], true, api)
    expect(outcome.succeeded).toEqual(['a', 'c'])
    expect(outcome.failed).toEqual([
      { id: 'bad', message: '写盘失败' },
      { id: 'boom', message: 'IPC 断了' },
    ])
  })
})

describe('deleteSessionsBatch', () => {
  it('逐个调用 chat:deleteSession；被 running 守卫拒绝的会话进失败项', async () => {
    const api = apiWith({
      deleteSession: vi.fn(async (id: string): Promise<Result<unknown>> => {
        if (id === 'busy') {
          return { ok: false, code: 'E_INVALID_STATE', message: '会话有正在运行的任务' }
        }
        return { ok: true, value: true }
      }),
    })
    const outcome = await deleteSessionsBatch(['busy', 'ok-1', 'ok-2'], api)
    expect(api.deleteSession).toHaveBeenCalledTimes(3)
    expect(outcome.succeeded).toEqual(['ok-1', 'ok-2'])
    expect(outcome.failed).toEqual([{ id: 'busy', message: '会话有正在运行的任务' }])
  })

  it('空列表不发 IPC', async () => {
    const api = apiWith({})
    const outcome = await deleteSessionsBatch([], api)
    expect(outcome).toEqual({ succeeded: [], failed: [] })
    expect(api.deleteSession).not.toHaveBeenCalled()
  })
})

describe('summarizeSessionBatchOutcome', () => {
  it('全成功：按动作给成功文案', () => {
    expect(summarizeSessionBatchOutcome('归档', { succeeded: ['a', 'b'], failed: [] })).toEqual({
      tone: 'ok',
      text: '已归档 2 个会话',
    })
    expect(summarizeSessionBatchOutcome('取消归档', { succeeded: ['a'], failed: [] })).toEqual({
      tone: 'ok',
      text: '已取消归档 1 个会话',
    })
    expect(summarizeSessionBatchOutcome('删除', { succeeded: ['a'], failed: [] })).toEqual({
      tone: 'ok',
      text: '已删除 1 个会话',
    })
  })

  it('全失败：动作失败 + 首条原因', () => {
    expect(
      summarizeSessionBatchOutcome('删除', {
        succeeded: [],
        failed: [{ id: 'a', message: '会话有正在运行的任务' }],
      }),
    ).toEqual({ tone: 'error', text: '删除失败：会话有正在运行的任务' })
  })

  it('部分失败：成功数 + 失败数 + 原因', () => {
    expect(
      summarizeSessionBatchOutcome('归档', {
        succeeded: ['a', 'b'],
        failed: [{ id: 'c', message: '权限不足' }],
      }),
    ).toEqual({ tone: 'error', text: '已归档 2 个会话，1 个失败：权限不足' })
  })
})
