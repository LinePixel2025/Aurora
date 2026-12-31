import type { CriterionKind, TaskObjective } from './objectives.js'

type AutomaticKind = Exclude<CriterionKind, 'manual'>

/** 由可信检查端读回的结构化观测，不从工具输出或聊天内容反序列化。 */
export interface VerificationEvidence {
  id: string
  producer: string
  observedAt: string
  jobId: string
  workspaceId: string
  criterionId: string
  criterionRevision: number
  kind: AutomaticKind
  scope: string
  objectVersion: string
  outcome: 'pass' | 'fail'
  exitCode?: number
  executedTests?: number
}

export interface VerificationObservation {
  workspaceId: string
  versions: ReadonlyMap<string, string>
  evidence: readonly VerificationEvidence[]
}

export interface VerificationItem {
  id: string
  label: string
  required: boolean
  status: 'verified' | 'missing' | 'manual'
  evidenceId?: string
}

export interface VerificationResult {
  jobId: string
  objectiveVersion: number
  passed: boolean
  items: readonly VerificationItem[]
}

export function verifyObjective(
  objective: TaskObjective,
  observation: VerificationObservation,
): VerificationResult {
  const items = objective.criteria.map((item): VerificationItem => {
    const base = { id: item.id, label: item.label, required: item.required }
    if (item.kind === 'manual') return { ...base, status: 'manual' }
    const version = observation.versions.get(item.scope)
    if (!version || observation.workspaceId !== objective.workspaceId) {
      return { ...base, status: 'missing' }
    }
    const matching = observation.evidence.filter(
      (record) =>
        record.id &&
        record.producer &&
        Number.isFinite(Date.parse(record.observedAt)) &&
        record.jobId === objective.jobId &&
        record.workspaceId === objective.workspaceId &&
        record.criterionId === item.id &&
        record.criterionRevision === item.revision &&
        record.kind === item.kind &&
        record.scope === item.scope &&
        record.objectVersion === version,
    )
    // Equal timestamps resolve conservatively. An older pass cannot override a newer failure.
    matching.sort((left, right) => Date.parse(right.observedAt) - Date.parse(left.observedAt))
    const evidence = matching[0]
    if (
      !evidence ||
      matching.some(
        (record) =>
          Date.parse(record.observedAt) === Date.parse(evidence.observedAt) && !isPass(record),
      )
    )
      return { ...base, status: 'missing' }
    return { ...base, status: 'verified', evidenceId: evidence.id }
  })
  return {
    jobId: objective.jobId,
    objectiveVersion: objective.version,
    passed: items.every((item) => !item.required || item.status === 'verified'),
    items,
  }
}

function isPass(record: VerificationEvidence): boolean {
  return (
    record.outcome === 'pass' &&
    ((record.kind !== 'command' && record.kind !== 'test') || record.exitCode === 0) &&
    (record.kind !== 'test' ||
      (Number.isSafeInteger(record.executedTests) && (record.executedTests ?? 0) > 0))
  )
}
