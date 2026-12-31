import { join } from 'node:path'
import type { FileSystemPort } from '@aurora/shared'
import { projectTaskContext } from '../context/taskContext.js'
import type { LoopCompletion } from '../loop/agentLoop.js'
import type { StoredMessage } from '../session/types.js'
import type { EffectLedgerState } from './effects.js'
import {
  objectiveForEntry,
  reviseObjective,
  validObjective,
  type ObjectiveDefinition,
  type ObjectiveEntry,
  type TaskObjective,
} from './objectives.js'
import {
  verifyObjective,
  type VerificationObservation,
  type VerificationResult,
} from './verification.js'

const MAX_REPAIRS = 2

export interface CompletionRecord {
  objective: TaskObjective
  priorObjectives?: readonly TaskObjective[]
  additionalUserMessageIds?: readonly string[]
  supersededUserMessageIds?: readonly string[]
  repairs: number
  lastRepair?: string
  failedActions?: readonly string[]
  decision?: { messageId: string; requestId: string; result: VerificationResult }
}

export interface CompletionStore {
  read(jobId: string): Promise<CompletionRecord | undefined>
  write(record: CompletionRecord): Promise<void>
}

export interface CompletionPorts {
  store: CompletionStore
  entry(input: { sessionId: string; origin: string; text: string }): ObjectiveEntry | undefined
  observe(objective: TaskObjective, signal?: AbortSignal): Promise<VerificationObservation>
  /** Optional read-only, current evidence lookup for provider context. */
  contextObservation?(
    objective: TaskObjective,
    signal?: AbortSignal,
  ): Promise<VerificationObservation>
  revise?(
    objective: TaskObjective,
    userMessage: StoredMessage,
  ): Promise<ObjectiveDefinition | undefined>
  autoRepair?: boolean
}

export function createFileCompletionStore(dir: string, fs: FileSystemPort): CompletionStore {
  const pathFor = (jobId: string) => {
    if (!/^[A-Za-z0-9_-]{1,120}$/.test(jobId)) throw new Error('Invalid completion job ID')
    return join(dir, `${jobId}.json`)
  }
  return {
    async read(jobId) {
      const path = pathFor(jobId)
      if (!(await fs.exists(path))) return undefined
      const record = JSON.parse(await fs.readFile(path)) as CompletionRecord
      if (
        !record ||
        !validObjective(record.objective, jobId) ||
        (record.priorObjectives !== undefined &&
          (!Array.isArray(record.priorObjectives) ||
            !record.priorObjectives.every(
              (item) => validObjective(item, jobId) && item.version < record.objective.version,
            ))) ||
        ![record.additionalUserMessageIds, record.supersededUserMessageIds].every(
          (ids) =>
            ids === undefined ||
            (Array.isArray(ids) && ids.every((id) => typeof id === 'string' && id !== '')),
        ) ||
        !Number.isSafeInteger(record.repairs) ||
        record.repairs < 0 ||
        record.repairs > MAX_REPAIRS
      )
        throw new Error('Invalid completion record')
      return record
    },
    async write(record) {
      const path = pathFor(record.objective.jobId)
      await fs.mkdirp(dir)
      await fs.writeFileAtomic(path, JSON.stringify(record) + '\n')
    },
  }
}

export function hasCommittedAnswer(
  record: CompletionRecord,
  messages: readonly StoredMessage[],
): boolean {
  const decision = record.decision
  return (
    decision?.result.passed === true &&
    decision.result.jobId === record.objective.jobId &&
    decision.result.objectiveVersion === record.objective.version &&
    record.objective.criteria.every(
      (criterion) =>
        !criterion.required ||
        decision.result.items.some(
          (item) => item.id === criterion.id && item.status === 'verified' && !!item.evidenceId,
        ),
    ) &&
    messages.some(
      (message) =>
        message.id === decision.messageId &&
        message.requestId === decision.requestId &&
        message.role === 'assistant' &&
        !message.toolCalls?.length,
    )
  )
}

export function createCompletion(input: {
  jobId: string
  requestId: string
  entry: ObjectiveEntry
  record?: CompletionRecord
  ports: CompletionPorts
  readLedger(): Promise<EffectLedgerState>
  syncUser(message: StoredMessage): Promise<void>
  commit: LoopCompletion['commit']
}): LoopCompletion {
  const { ports, jobId, entry, requestId } = input
  let state = input.record
  let result: VerificationResult | undefined
  let nextRepair: string | undefined
  async function save(record: CompletionRecord): Promise<void> {
    await ports.store.write(record)
    state = record
  }
  return {
    diagnostics: () =>
      state && { objectiveVersion: state.objective.version, repairs: state.repairs },
    async taskContext(signal) {
      if (!state) throw new Error('缺少已保存的验收目标')
      const {
        objective,
        priorObjectives,
        failedActions,
        additionalUserMessageIds,
        supersededUserMessageIds,
      } = state
      const ledger = await input.readLedger()
      const observation = await ports.contextObservation?.(objective, signal).catch(() => undefined)
      return projectTaskContext({
        objective,
        ledger,
        ...(priorObjectives === undefined ? {} : { priorObjectives }),
        ...(additionalUserMessageIds === undefined ? {} : { additionalUserMessageIds }),
        ...(supersededUserMessageIds === undefined ? {} : { supersededUserMessageIds }),
        ...(observation === undefined ? {} : { observation }),
        failedActions:
          failedActions?.filter((item) => item.startsWith(`${objective.version}:`)).length ?? 0,
      })
    },
    async onUserMessage(message, kind) {
      await input.syncUser(message)
      if (kind === 'initial') {
        const objective = objectiveForEntry(entry, { jobId, userMessageId: message.id })
        if (!objective) throw new Error('验收目标无效')
        await save({ objective, repairs: 0 })
      } else if (state) {
        const definition = await ports.revise?.(state.objective, message)
        if (!definition) {
          await save({
            ...state,
            additionalUserMessageIds: [...(state.additionalUserMessageIds ?? []), message.id],
          })
          return
        }
        const objective = reviseObjective(state.objective, { messageId: message.id, definition })
        if (!objective) throw new Error('验收目标修订无效')
        await save({
          objective,
          repairs: state.repairs,
          priorObjectives: [...(state.priorObjectives ?? []), state.objective],
          supersededUserMessageIds: [
            ...new Set([
              ...(state.supersededUserMessageIds ?? []),
              ...(state.additionalUserMessageIds ?? []),
            ]),
          ],
        })
      }
    },
    async assess({ canRepair, signal }) {
      nextRepair = undefined
      result = undefined
      if (!state) return { kind: 'pause', detail: '缺少已保存的验收目标' }
      const objective = state.objective
      try {
        result = verifyObjective(objective, await ports.observe(objective, signal))
      } catch {
        return { kind: 'pause', detail: '无法读取当前验收证据' }
      }
      if (result.passed) {
        const checked = result.items.filter((item) => item.status === 'verified')
        const unchecked = result.items.filter((item) => item.status !== 'verified')
        const line = (label: string, items: VerificationResult['items']) =>
          `${label}：${items.map((item) => item.label.replace(/\s+/g, ' ').slice(0, 100)).join('、')}`
        const summary = [
          line('已核验', checked),
          ...(unchecked.length ? [line('待确认', unchecked)] : []),
        ]
        return { kind: 'verified', summary: summary.join('\n').slice(0, 1000) }
      }
      const gaps = result.items.filter((item) => item.required && item.status !== 'verified')
      const detail = `待核验：${gaps.map((item) => item.label).join('、')}`.slice(0, 300)
      const fingerprint = JSON.stringify([objective.version, gaps.map((item) => item.id).sort()])
      if (signal?.aborted || ports.autoRepair !== true) return { kind: 'pause', detail }
      if (gaps.some((item) => item.status === 'manual'))
        return { kind: 'pause', detail: `${detail}。请人工确认` }
      if (!canRepair || state.repairs >= MAX_REPAIRS)
        return { kind: 'pause', detail: `${detail}。本次修复额度已用尽` }
      if (state.lastRepair === fingerprint)
        return { kind: 'pause', detail: `${detail}。修复后缺口未变化` }
      nextRepair = fingerprint
      return { kind: 'repair', detail }
    },
    async reserveRepair() {
      if (!state || nextRepair === undefined) throw new Error('验收修复未获准')
      await save({ ...state, repairs: state.repairs + 1, lastRepair: nextRepair })
      nextRepair = undefined
    },
    repeatedFailure(fingerprint) {
      return (
        state?.lastRepair !== undefined &&
        state.failedActions?.includes(`${state.objective.version}:${fingerprint}`) === true
      )
    },
    async noteFailedActions(fingerprints) {
      if (!state || fingerprints.length === 0) return
      const objectiveVersion = state.objective.version
      const scoped = fingerprints.map((fingerprint) => `${objectiveVersion}:${fingerprint}`)
      const failedActions = [...new Set([...(state.failedActions ?? []), ...scoped])].slice(-64)
      await save({ ...state, failedActions })
    },
    async commit(message, progress) {
      if (
        !state ||
        !message.id ||
        !result?.passed ||
        result.objectiveVersion !== state.objective.version
      ) {
        throw new Error('验收结论不可提交')
      }
      await save({ ...state, decision: { messageId: message.id, requestId, result } })
      await input.commit(message, progress)
    },
  }
}
