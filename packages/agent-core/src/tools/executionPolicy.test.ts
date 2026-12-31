import { describe, expect, it } from 'vitest'
import { commandPolicy } from './executionPolicy.js'

describe('命令策略', () => {
  const base = {
    mode: 'confirm',
    enabled: true,
    origin: 'chat',
    sessionId: 's',
    confirmation: 'machine',
    revoked: false,
    environment: 'trusted',
  } as const
  it.each([
    'chat',
    'center',
    'automation',
    'subagent',
    'file-awareness',
    'edge-bar',
    'resume',
    'unknown',
  ])('%s 来源与档位', (origin) => {
    for (const mode of ['readonly', 'confirm', 'auto'] as const) {
      expect(commandPolicy({ enabled: true, mode })).toBe(
        mode === 'readonly' ? 'readonly' : 'confirm',
      )
      expect(commandPolicy({ ...base, mode, origin })).toBe(
        mode === 'readonly'
          ? 'readonly'
          : ['file-awareness', 'unknown'].includes(origin)
            ? 'origin-denied'
            : 'allow',
      )
    }
  })
  it('拒绝缺失资源、撤销与无确认的调用', () => {
    expect(commandPolicy({ ...base, enabled: false })).toBe('disabled')
    expect(commandPolicy({ ...base, revoked: true })).toBe('revoked')
    expect(commandPolicy({ ...base, sessionId: '' })).toBe('session-required')
    expect(commandPolicy({ ...base, confirmation: undefined })).toBe('confirmation-required')
    expect(commandPolicy({ ...base, confirmation: 'user' })).toBe('allow')
    expect(commandPolicy({ ...base, environment: 'restricted' })).toBe('project-required')
    expect(commandPolicy({ ...base, environment: 'restricted', projectRoot: 'project' })).toBe(
      'isolation-unavailable',
    )
    expect(
      commandPolicy({
        ...base,
        environment: 'restricted',
        projectRoot: 'project',
        endpointAvailable: true,
      }),
    ).toBe('allow')
    expect(
      commandPolicy({
        ...base,
        environment: 'restricted',
        projectRoot: 'project',
        endpointAvailable: true,
        confirmation: undefined,
      }),
    ).toBe('confirmation-required')
  })
  it('策略代次、执行端与句柄变化使旧批准失效', () => {
    expect(commandPolicy({ ...base, generation: 2, approvedGeneration: 1 })).toBe('policy-changed')
    expect(commandPolicy({ ...base, generation: 2, approvedGeneration: 2 })).toBe('allow')
    expect(commandPolicy({ ...base, endpointAvailable: false })).toBe('endpoint-unavailable')
    expect(commandPolicy({ ...base, executionHandle: 'b', approvedExecutionHandle: 'a' })).toBe(
      'handle-invalid',
    )
  })
})
