import { describe, expect, it } from 'vitest'
import { createCompletion, type CompletionRecord, type CompletionStore } from './completion.js'
import type { ObjectiveDefinition } from './objectives.js'
import type { StoredMessage } from '../session/types.js'

function message(id: string, content: string): StoredMessage {
  return {
    id,
    role: 'user',
    content,
    createdAt: '2026-12-27T00:00:00Z',
  }
}

describe('受控完成状态', () => {
  it('失败动作指纹绑定目标版本：同版本拦截，修订目标后允许重试', async () => {
    const definition: ObjectiveDefinition = {
      source: { kind: 'user', reference: 'request' },
      workspaceId: 'project',
      constraints: [],
      criteria: [
        {
          id: 'file',
          label: '成果文件',
          kind: 'file',
          required: true,
          scope: 'result.txt',
        },
      ],
    }
    let saved: CompletionRecord | undefined
    const store: CompletionStore = {
      read: async () => saved,
      write: async (record) => {
        saved = record
      },
    }
    const completion = createCompletion({
      readLedger: async () => ({ steps: {} }),
      jobId: 'job',
      requestId: 'request-1',
      entry: { kind: 'execute', definition },
      ports: {
        store,
        entry: () => undefined,
        observe: async () => ({ workspaceId: 'project', versions: new Map(), evidence: [] }),
        revise: async (objective) => ({
          ...definition,
          criteria: objective.criteria.map((item) => ({ ...item, scope: 'result-v2.txt' })),
        }),
        autoRepair: true,
      },
      syncUser: async () => {},
      commit: async () => {},
    })

    await completion.onUserMessage?.(message('u1', '生成文件'), 'initial')
    expect(await completion.assess({ round: 0, canRepair: true })).toMatchObject({
      kind: 'repair',
    })
    await completion.reserveRepair?.()
    await completion.noteFailedActions?.(['fingerprint'])
    expect(completion.repeatedFailure?.('fingerprint')).toBe(true)

    await completion.onUserMessage?.(message('u2', '改到新文件'), 'interjection')
    expect(saved?.objective.version).toBe(2)
    expect(completion.repeatedFailure?.('fingerprint')).toBe(false)
    await completion.noteFailedActions?.(['fingerprint'])
    expect(completion.repeatedFailure?.('fingerprint')).toBe(false)
    expect(await completion.assess({ round: 1, canRepair: true })).toMatchObject({
      kind: 'repair',
    })
    await completion.reserveRepair?.()
    expect(completion.repeatedFailure?.('fingerprint')).toBe(true)
  })
})
