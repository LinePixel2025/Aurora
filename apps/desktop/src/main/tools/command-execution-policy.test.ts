import { describe, expect, it } from 'vitest'
import { createDefaultSettings, createMemoryLogger } from '@aurora/shared'
import { createCommandPolicyRuntime } from './command-execution-policy.js'

describe('命令策略运行时适配', () => {
  const base = {
    sessionId: 's1',
    origin: 'chat',
    confirmation: 'machine' as const,
  }

  it('允许路径与拒绝路径使用同一纯判定：拒绝后执行计数为零', async () => {
    const settings = createDefaultSettings()
    const runtime = createCommandPolicyRuntime({
      getSettings: () => settings,
      sessionPermission: async () => undefined,
      sessionProjectId: () => 'p1',
      sessionProjectRoot: () => 'D:\\proj',
      restricted: () => false,
      logger: createMemoryLogger(),
      executionHandle: 'handle-1',
    })
    const before = await runtime.generation('s1')
    expect(
      await runtime.evaluate({ ...base, policyGeneration: before, executionHandle: 'handle-1' }),
    ).toBe('allow')
    settings.agent.permissionMode = 'readonly'
    expect(
      await runtime.evaluate({ ...base, policyGeneration: before, executionHandle: 'handle-1' }),
    ).toBe('readonly')
    settings.agent.permissionMode = 'auto'
    expect(
      await runtime.evaluate({ ...base, policyGeneration: before, executionHandle: 'handle-1' }),
    ).toBe('policy-changed')
  })

  it('受限模式无隔离执行端：缺根、撤销、句柄变化与未知来源都拒绝', async () => {
    const settings = createDefaultSettings()
    let restricted = true
    let sandboxReady = false
    const runtime = createCommandPolicyRuntime({
      getSettings: () => settings,
      sessionPermission: async () => undefined,
      sessionProjectId: () => 'p1',
      sessionProjectRoot: () => 'D:\\proj',
      restricted: () => restricted,
      endpointAvailable: () => sandboxReady,
      executionHandle: 'handle-1',
    })
    const generation = await runtime.generation('s1')
    const context = { ...base, policyGeneration: generation, executionHandle: 'handle-1' }
    expect(await runtime.evaluate(context)).toBe('isolation-unavailable')
    expect(await runtime.evaluate({ ...context, signal: AbortSignal.abort() })).toBe('revoked')
    expect(await runtime.evaluate({ ...context, executionHandle: 'other' })).toBe('handle-invalid')
    expect(await runtime.evaluate({ ...context, origin: 'unknown' })).toBe('origin-denied')
    expect(await runtime.evaluate({ ...context, origin: undefined })).toBe('origin-denied')
    expect(await runtime.evaluate({ ...context, sessionId: '' })).toBe('session-required')
    // 驱动就绪后受限命令通过策略（仍需确认出处与当前代次）；驱动再次失活立即拒绝且旧代次失效。
    sandboxReady = true
    const readyGeneration = await runtime.generation('s1')
    expect(readyGeneration).not.toBe(generation)
    expect(await runtime.evaluate({ ...context, policyGeneration: readyGeneration })).toBe('allow')
    expect(await runtime.evaluate({ ...context, policyGeneration: generation })).toBe(
      'policy-changed',
    )
    sandboxReady = false
    restricted = false
    expect(await runtime.evaluate(context)).toBe('policy-changed')
  })

  it('会话覆盖、项目绑定与执行句柄变化都改变策略代次', async () => {
    const settings = createDefaultSettings()
    let override: 'readonly' | 'confirm' | undefined
    let project = 'p1'
    const runtime = createCommandPolicyRuntime({
      getSettings: () => settings,
      sessionPermission: async () => override,
      sessionProjectId: () => project,
      sessionProjectRoot: () => (project === '' ? undefined : 'D:\\proj'),
      restricted: () => false,
    })
    const first = await runtime.generation('s1')
    override = 'confirm'
    expect(await runtime.generation('s1')).not.toBe(first)
    override = undefined
    project = 'p2'
    expect(await runtime.generation('s1')).not.toBe(first)
    const second = await runtime.generation('s1')
    runtime.bump()
    expect(await runtime.generation('s1')).not.toBe(second)
  })

  it('checks the managed child command against the parent permission generation', async () => {
    const settings = createDefaultSettings()
    const runtime = createCommandPolicyRuntime({
      getSettings: () => settings,
      sessionProjectRoot: () => 'D:\\proj',
    })
    const policyGeneration = await runtime.generation('s1')
    const sessionId = 's1-child-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa-sub'
    expect(
      await runtime.evaluate({ ...base, sessionId, origin: 'subagent', policyGeneration }),
    ).toBe('allow')
    settings.agent.permissionMode = 'readonly'
    expect(
      await runtime.evaluate({ ...base, sessionId, origin: 'subagent', policyGeneration }),
    ).toBe('readonly')
  })
})
