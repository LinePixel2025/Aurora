import { expect, it } from 'vitest'
import type { EffectStep } from '../jobs/effects.js'
import type { TaskObjective } from '../jobs/objectives.js'
import { projectTaskContext } from './taskContext.js'

it('keeps unresolved operations across instruction revisions and discards other jobs and raw operation metadata', () => {
  const current: TaskObjective = {
    jobId: 'job-a',
    workspaceId: 'project-a',
    version: 2,
    originalUserMessageId: 'old-user',
    userMessageId: 'current-user',
    source: { kind: 'user', reference: 'current-user' },
    constraints: ['keep the current requirement', 'keep the current requirement'],
    criteria: [
      {
        id: 'file',
        label: 'Check file',
        kind: 'file',
        scope: 'new.txt',
        required: true,
        revision: 2,
      },
    ],
  }
  const prior: TaskObjective = {
    ...current,
    version: 1,
    userMessageId: 'old-user',
    constraints: ['obsolete requirement'],
    criteria: [{ ...current.criteria[0]!, scope: 'old.txt', revision: 1 }],
  }
  const pending: EffectStep = {
    key: 'known-step',
    ref: {
      jobId: 'job-a',
      sessionId: 'session',
      instructionVersion: 'instr-1',
      round: 1,
      callId: 'unresolved-step',
    },
    attempt: 1,
    startedAttempts: 1,
    tool: 'fixture',
    semantics: 'opaque',
    status: 'started',
    targetDigest: 'DO_NOT_SEND_TARGET_METADATA',
  }
  const foreign: EffectStep = {
    ...pending,
    key: 'foreign',
    ref: { ...pending.ref, jobId: 'job-b', callId: 'foreign-step' },
  }
  const input = {
    objective: current,
    priorObjectives: [prior, prior],
    ledger: { steps: { foreign, pending } },
    failedActions: 0,
  }
  const context = projectTaskContext(input)
  expect(projectTaskContext({ ...input, ledger: { steps: { pending, foreign } } })).toEqual(context)
  expect(context.currentUserMessageIds).toEqual(new Set(['current-user']))
  expect(context.obsoleteUserMessageIds).toEqual(new Set(['old-user']))
  expect(context.content).toContain('"obsoleteItems":["file@1"]')
  expect(context.content).toContain(
    '"pendingOperations":[{"call":"unresolved-step","round":1,"tool":"fixture","status":"needs-review"}]',
  )
  expect(context.content.match(/keep the current requirement/g)).toHaveLength(1)
  expect(context.content).not.toMatch(
    /obsolete requirement|foreign-step|DO_NOT_SEND_TARGET_METADATA/,
  )
})
