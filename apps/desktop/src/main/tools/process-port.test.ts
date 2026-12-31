import { describe, expect, it, vi } from 'vitest'
import { createDefaultSettings, createMemoryLogger } from '@aurora/shared'
import type { Settings } from '@aurora/shared'
import type { ProcessToolPort } from '@aurora/agent-core'
import type { PersistentProcessService, ProcessWriteResult } from './persistent-process-service.js'
import { createProcessToolPort, type ProcessToolPortDeps } from './process-port.js'

function fixture() {
  const settings: Settings = createDefaultSettings()
  const service = {
    start: vi.fn(async () => ({ outcome: 'ready', ready: true, handle: 'h-1' })),
    listForSession: vi.fn(() => [
      {
        handle: 'h-1',
        sessionId: 's-1',
        jobId: 's-1',
        commandSummary: 'node s.js',
        state: 'running',
        readiness: 'ready',
        startedAtMs: 1,
        exitCode: null,
        lastOutput: 'ok',
      },
    ]),
    read: vi.fn(async () => ({
      text: 'hi',
      nextCursor: 2,
      lostBytes: 0,
      truncated: false,
      state: 'running',
      readiness: 'ready',
      exitCode: null,
    })),
    writeInput: vi.fn(async (): Promise<ProcessWriteResult> => ({
      written: true,
      bytesWritten: 4,
    })),
    stop: vi.fn(async () => undefined),
  }
  const deps: ProcessToolPortDeps = {
    service: () => service as unknown as PersistentProcessService,
    available: () => true,
    getSettings: () => settings,
    sessionPermission: async () => undefined,
    isPlanActive: () => false,
    projectRootOf: () => 'D:\\proj',
    evaluate: vi.fn(async () => 'allow'),
    refreshGeneration: vi.fn(async () => 3),
    logger: createMemoryLogger(),
  }
  const port: ProcessToolPort = createProcessToolPort(deps)
  return { settings, service, deps, port }
}

const ctx = { sessionId: 's-1', origin: 'chat', confirmation: 'user' as const }

describe('createProcessToolPort（T06.6 主进程策略门面）', () => {
  it('start 透传隔离项目根与就绪文件、策略复核 allow 后才启动', async () => {
    const { service, deps, port } = fixture()
    const res = await port.start(
      { command: 'node s.js', shell: 'powershell', readyFile: 'ready.flag', readyTimeoutMs: 5000 },
      ctx,
    )
    expect(res).toMatchObject({ outcome: 'ready', ready: true, handle: 'h-1' })
    expect(deps.refreshGeneration).toHaveBeenCalledWith('s-1')
    expect(deps.evaluate).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 's-1', origin: 'chat', confirmation: 'user' }),
    )
    expect(service.start).toHaveBeenCalledWith(
      expect.objectContaining({
        command: 'node s.js',
        shell: 'powershell',
        projectRoot: 'D:\\proj',
        readyProbe: { file: 'ready.flag' },
        readyTimeoutMs: 5000,
      }),
    )
  })

  it.each([
    ['subagent origin', { ...ctx, origin: 'subagent' }, 'E_PROCESS_ORIGIN_DENIED'],
    ['automation origin', { ...ctx, origin: 'automation' }, 'E_PROCESS_ORIGIN_DENIED'],
    ['center origin', { ...ctx, origin: 'center' }, 'E_PROCESS_ORIGIN_DENIED'],
    ['subagent session', { ...ctx, sessionId: 's-1-sub' }, 'E_PROCESS_ORIGIN_DENIED'],
    ['automation session', { ...ctx, sessionId: 'auto-1' }, 'E_PROCESS_ORIGIN_DENIED'],
  ])('拒绝 %s 且零服务调用', async (_label, badCtx, code) => {
    const { service, port } = fixture()
    await expect(port.start({ command: 'x', shell: 'cmd' }, badCtx)).rejects.toThrow(code)
    expect(service.start).not.toHaveBeenCalled()
  })

  it('只读档 / 计划模式 / 驱动不可用 / 无项目根全部拒绝且零服务调用', async () => {
    const readonly = fixture()
    readonly.settings.agent.permissionMode = 'readonly'
    await expect(readonly.port.list(ctx)).rejects.toThrow('E_PROCESS_READONLY')
    expect(readonly.service.listForSession).not.toHaveBeenCalled()

    const plan = fixture()
    plan.deps.isPlanActive = () => true
    await expect(plan.port.read({ handle: 'h-1' }, ctx)).rejects.toThrow('E_PROCESS_PLAN_MODE')
    expect(plan.service.read).not.toHaveBeenCalled()

    const down = fixture()
    down.deps.available = () => false
    await expect(down.port.stop({ handle: 'h-1' }, ctx)).rejects.toThrow('E_PROCESS_UNAVAILABLE')
    expect(down.service.stop).not.toHaveBeenCalled()

    const noProject = fixture()
    noProject.deps.projectRootOf = () => undefined
    await expect(noProject.port.start({ command: 'x', shell: 'cmd' }, ctx)).rejects.toThrow(
      'E_PROCESS_PROJECT_REQUIRED',
    )
    expect(noProject.service.start).not.toHaveBeenCalled()
  })

  it('write 策略拒绝时仍以 confirmed=false 走 0 字节并释放句柄，再抛策略错误', async () => {
    const { service, deps, port } = fixture()
    vi.mocked(deps.evaluate).mockResolvedValueOnce('policy-changed')
    vi.mocked(service.writeInput).mockResolvedValueOnce({
      written: false,
      bytesWritten: 0,
      refused: 'approval-denied',
    })
    await expect(port.write({ handle: 'h-1', text: 'x\n' }, ctx)).rejects.toThrow(
      'E_PROCESS_POLICY:policy-changed',
    )
    expect(service.writeInput).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 's-1' }),
      'h-1',
      'x\n',
      { confirmed: false },
    )
  })

  it('write 通过时以 confirmed=true 写入并格式化结果；取消 → 0 字节与释放提示', async () => {
    const { service, port } = fixture()
    const ok = await port.write({ handle: 'h-1', text: 'hi\n' }, ctx)
    expect(ok).toMatchObject({ written: true, bytesWritten: 4 })
    expect(service.writeInput).toHaveBeenCalledWith(expect.anything(), 'h-1', 'hi\n', {
      confirmed: true,
    })

    const ac = new AbortController()
    ac.abort()
    vi.mocked(service.writeInput).mockResolvedValueOnce({
      written: false,
      bytesWritten: 0,
      refused: 'cancelled',
    })
    const cancelled = await port.write({ handle: 'h-1', text: 'x' }, { ...ctx, signal: ac.signal })
    expect(cancelled).toMatchObject({ written: false, bytesWritten: 0 })
    expect(cancelled.message).toContain('0 字节')
  })

  it('read/list/stop 透传并拒绝跨会话（服务层 sameScope 抛错不吞）', async () => {
    const { service, port } = fixture()
    const list = await port.list(ctx)
    expect(list[0]).toMatchObject({ handle: 'h-1', state: 'running', readiness: 'ready' })
    const read = await port.read({ handle: 'h-1' }, ctx)
    expect(read).toMatchObject({ text: 'hi', nextCursor: 2 })
    await port.stop({ handle: 'h-1' }, ctx)
    expect(service.stop).toHaveBeenCalledTimes(1)

    vi.mocked(service.stop).mockRejectedValueOnce(new Error('E_PROCESS_UNAVAILABLE'))
    await expect(port.stop({ handle: 'h-x' }, ctx)).rejects.toThrow('E_PROCESS_UNAVAILABLE')
  })
})
