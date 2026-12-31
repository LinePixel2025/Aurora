export type ObjectiveSource =
  | { kind: 'user' | 'template'; reference: string }
  | { kind: 'plan'; reference: string; approved: boolean }

export type CriterionKind = 'file' | 'command' | 'test' | 'ui' | 'manual'

export interface ObjectiveCriterion {
  id: string
  label: string
  kind: CriterionKind
  scope: string
  required: boolean
}

export interface ObjectiveDefinition {
  source: ObjectiveSource
  workspaceId: string
  constraints: readonly string[]
  criteria: readonly ObjectiveCriterion[]
}

export interface TaskObjective extends Omit<ObjectiveDefinition, 'criteria'> {
  jobId: string
  version: number
  originalUserMessageId: string
  userMessageId: string
  criteria: readonly (ObjectiveCriterion & { revision: number })[]
}

export type ObjectiveEntry =
  | { kind: 'conversation' | 'advice' | 'plan-pending' | 'plan-rejected' }
  | { kind: 'execute'; definition: ObjectiveDefinition }
  | { kind: 'resume'; objective: TaskObjective }

function validDefinition(definition: ObjectiveDefinition): boolean {
  const { workspaceId, source, criteria } = definition
  return (
    workspaceId.trim() !== '' &&
    source.reference.trim() !== '' &&
    ['user', 'template', 'plan'].includes(source.kind) &&
    (source.kind !== 'plan' || source.approved) &&
    Array.isArray(definition.constraints) &&
    definition.constraints.every(
      (constraint) => typeof constraint === 'string' && constraint.trim() !== '',
    ) &&
    criteria.some((item) => item.required) &&
    criteria.every(
      (item) =>
        [item.id, item.label, item.scope].every(
          (value) => typeof value === 'string' && value.trim() !== '',
        ) &&
        ['file', 'command', 'test', 'ui', 'manual'].includes(item.kind) &&
        typeof item.required === 'boolean',
    ) &&
    new Set(criteria.map((item) => item.id)).size === criteria.length
  )
}

export function validObjective(value: TaskObjective, jobId: string): boolean {
  return (
    value?.jobId === jobId &&
    typeof value.originalUserMessageId === 'string' &&
    value.originalUserMessageId.trim() !== '' &&
    typeof value.userMessageId === 'string' &&
    value.userMessageId.trim() !== '' &&
    Number.isSafeInteger(value.version) &&
    value.version > 0 &&
    validDefinition(value) &&
    value.criteria.every(
      (item) =>
        Number.isSafeInteger(item.revision) && item.revision > 0 && item.revision <= value.version,
    )
  )
}

export function objectiveForEntry(
  entry: ObjectiveEntry,
  ref: { jobId: string; userMessageId: string },
): TaskObjective | undefined {
  if (entry.kind === 'resume') {
    return entry.objective.jobId === ref.jobId ? entry.objective : undefined
  }
  if (entry.kind !== 'execute' || !validDefinition(entry.definition) || !ref.userMessageId) return
  return {
    ...entry.definition,
    ...ref,
    originalUserMessageId: ref.userMessageId,
    version: 1,
    criteria: entry.definition.criteria.map((item) => ({ ...item, revision: 1 })),
  }
}

/** Only the host can revise objectives from a persisted user message. */
export function reviseObjective(
  current: TaskObjective,
  revision: { messageId: string; definition: ObjectiveDefinition },
): TaskObjective | undefined {
  const { definition, messageId } = revision
  if (!messageId || messageId === current.userMessageId || !validDefinition(definition)) return
  const version = current.version + 1
  const sameContext =
    current.workspaceId === definition.workspaceId &&
    current.constraints.length === definition.constraints.length &&
    current.constraints.every((constraint, index) => constraint === definition.constraints[index])
  const previous = new Map(current.criteria.map((item) => [item.id, item]))
  return {
    ...definition,
    jobId: current.jobId,
    originalUserMessageId: current.originalUserMessageId,
    userMessageId: messageId,
    version,
    criteria: definition.criteria.map((item) => {
      const old = previous.get(item.id)
      const unchanged =
        sameContext &&
        old?.label === item.label &&
        old.kind === item.kind &&
        old.scope === item.scope &&
        old.required === item.required
      return { ...item, revision: unchanged ? old.revision : version }
    }),
  }
}
