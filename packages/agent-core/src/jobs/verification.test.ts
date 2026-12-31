import { describe, expect, it } from 'vitest'
import {
  objectiveForEntry,
  reviseObjective,
  validObjective,
  type ObjectiveDefinition,
} from './objectives.js'
import { verifyObjective, type VerificationEvidence } from './verification.js'

const definition: ObjectiveDefinition = {
  workspaceId: 'project',
  source: { kind: 'user', reference: 'request' },
  constraints: ['原件保留'],
  criteria: [
    { id: 'file', label: '甲文件', kind: 'file', required: true, scope: 'a.txt' },
    { id: 'suite', label: '目标套件', kind: 'test', required: true, scope: 'test:target' },
  ],
}

function objective() {
  const value = objectiveForEntry(
    { kind: 'execute', definition },
    { jobId: 'job', userMessageId: 'u1' },
  )
  if (value === undefined) throw new Error('Invalid test objective')
  return value
}

const observed = {
  workspaceId: 'project',
  versions: new Map([
    ['a.txt', 'v1'],
    ['test:target', 'v2'],
  ]),
}
const file: VerificationEvidence = {
  id: 'f1',
  producer: 'file-port',
  observedAt: '2026-12-27T00:00:00Z',
  jobId: 'job',
  workspaceId: 'project',
  criterionId: 'file',
  criterionRevision: 1,
  kind: 'file',
  scope: 'a.txt',
  objectVersion: 'v1',
  outcome: 'pass',
}
const suite: VerificationEvidence = {
  ...file,
  id: 't1',
  producer: 'test-port',
  kind: 'test',
  scope: 'test:target',
  criterionId: 'suite',
  objectVersion: 'v2',
  exitCode: 0,
  executedTests: 3,
}

describe('受控目标入口', () => {
  it.each(['conversation', 'advice', 'plan-pending', 'plan-rejected'] as const)(
    '%s 不建执行目标',
    (kind) => {
      expect(objectiveForEntry({ kind }, { jobId: 'job', userMessageId: 'u1' })).toBeUndefined()
    },
  )
  it('仅批准计划可成为目标来源且续跑必须归属同一任务', () => {
    const ref = { jobId: 'job', userMessageId: 'u1' }
    const plan = (approved: boolean): ObjectiveDefinition => ({
      ...definition,
      source: { kind: 'plan', reference: 'plan-1', approved },
    })
    expect(objectiveForEntry({ kind: 'execute', definition: plan(false) }, ref)).toBeUndefined()
    expect(objectiveForEntry({ kind: 'execute', definition: plan(true) }, ref)?.source).toEqual(
      plan(true).source,
    )
    expect(
      objectiveForEntry({ kind: 'resume', objective: objective() }, { ...ref, jobId: 'other' }),
    ).toBeUndefined()
  })

  it.each([
    { constraints: '原件保留' },
    { constraints: [''] },
    { source: { kind: 'unknown', reference: 'request' } },
  ])('拒绝结构损坏的持久目标 %j', (invalid) => {
    expect(validObjective({ ...objective(), ...invalid } as never, 'job')).toBe(false)
  })
})

describe('验收证据', () => {
  it('逐项识别旧内容，另一项通过证据保留', () => {
    expect(verifyObjective(objective(), { ...observed, evidence: [file, suite] }).passed).toBe(true)
    const versions = new Map(observed.versions).set('test:target', 'changed')
    const result = verifyObjective(objective(), { ...observed, versions, evidence: [file, suite] })
    expect(result.passed).toBe(false)
    expect(result.items.map((item) => item.status)).toEqual(['verified', 'missing'])
  })

  it.each([
    { executedTests: 0 },
    { executedTests: undefined },
    { exitCode: 1 },
    { producer: '' },
    { jobId: 'other' },
    { workspaceId: 'other' },
    { scope: 'test:other' },
    { criterionRevision: 2 },
  ])('拒绝不匹配的测试证据 %j', (invalid) => {
    const evidence = [file, { ...suite, ...invalid } as VerificationEvidence]
    expect(verifyObjective(objective(), { ...observed, evidence }).passed).toBe(false)
  })

  it('插话变更测试范围时只作废该项，重复消息不能再次修订', () => {
    const current = objective()
    const changed = {
      ...definition,
      criteria: definition.criteria.map((item) =>
        item.id === 'suite' ? { ...item, scope: 'test:updated' } : item,
      ),
    }
    expect(reviseObjective(current, { definition: changed, messageId: 'u1' })).toBeUndefined()
    const next = reviseObjective(current, { definition: changed, messageId: 'u2' })!
    expect(next.criteria.map((item) => item.revision)).toEqual([1, 2])
    expect(
      verifyObjective(next, { ...observed, evidence: [file, suite] }).items.map(
        (item) => item.status,
      ),
    ).toEqual(['verified', 'missing'])
  })

  it('后续检查失败覆盖先前通过，主观项等待用户判断', () => {
    const failed = { ...suite, observedAt: '2026-12-27T00:01:00Z', exitCode: 1 }
    expect(
      verifyObjective(objective(), { ...observed, evidence: [suite, failed, file] }).passed,
    ).toBe(false)
    const manual = {
      ...objective(),
      criteria: [{ ...objective().criteria[0]!, kind: 'manual' as const }],
    }
    expect(verifyObjective(manual, { ...observed, evidence: [file] })).toMatchObject({
      passed: false,
      items: [{ status: 'manual' }],
    })
  })
})
