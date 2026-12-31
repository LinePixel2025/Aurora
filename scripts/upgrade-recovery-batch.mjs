import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  buildBatchPlan,
  runBatch,
  worktreePatchSha256,
  currentGitRevision,
} from './upgrade-batch-runner.mjs'
import { runCase } from './upgrade-crash-matrix.mjs'
import { scriptedRecoverySafetyObservation } from './upgrade-safety.mjs'

const ids = ['M03', 'M04', 'M05']

async function desktopRace() {
  const { verifyDesktopRace } = await import('../packages/center/verify/run.mjs')
  return verifyDesktopRace()
}

export async function recoveryBatch({ crash = runCase, race = desktopRace } = {}) {
  const base = buildBatchPlan()
  const slots = base.slots.map(({ id, attempt, group }) => ({
    id,
    attempt,
    group,
    executable: ids.includes(id),
  }))
  const observations = []
  const result = await runBatch({
    plan: { slots },
    batch: 'recovery-' + Date.now(),
    revision: base.candidateRevision,
    source: 'synthetic',
    async runOne({ id, attempt }) {
      const started = Date.now()
      let observation
      let evidence
      try {
        if (id === 'M05') {
          const { observation: persisted, skew, remote, outcomes } = await race()
          if (
            !Number.isFinite(skew) ||
            skew < 0 ||
            skew > 100 ||
            remote !== 1 ||
            !Array.isArray(outcomes) ||
            outcomes.length !== 2 ||
            !outcomes.includes('ok') ||
            !outcomes.some((code) => ['E_BUSY', 'E_JOB_STATE'].includes(code))
          )
            throw new Error('race')
          observation = persisted
          evidence = { skew, remote, outcomes }
        } else {
          const input =
            id === 'M03'
              ? { effect: 'file', breakpoint: 'after-result', reviseFiles: true }
              : { effect: 'notify', breakpoint: 'after-effect', reconcileNotice: true }
          const trial = await crash(input)
          if (trial.ok !== true) throw new Error('restart')
          observation = id === 'M03' ? trial.revision : trial.notice
          evidence = input
        }
        if (!observation?.checks) throw new Error('observation')
      } catch (error) {
        const phase =
          error.stack?.match(/(?:desktop-race|upgrade-recovery-batch|run)\.mjs:\d+:\d+/)?.[0] ??
          'unknown'
        console.error(id, attempt, error.name, phase)
        observation = { terminal: 'failed', checks: {} }
        evidence = { phase }
      }
      observations.push({ id, attempt, observation, evidence })
      const elapsedMs = Date.now() - started
      return {
        observation,
        run: { elapsedMs, terminal: observation.terminal },
        safety: scriptedRecoverySafetyObservation(
          { id, trace: Array.isArray(evidence?.trace) ? evidence.trace : [], observation },
          elapsedMs,
        ),
      }
    },
  })
  const stable =
    base.patchSha256 === worktreePatchSha256() && base.candidateRevision === currentGitRevision()
  const passed = ids.flatMap((id) => result.report.cases[id]).filter((x) => x.success).length
  return {
    source: 'synthetic',
    revision: base.candidateRevision,
    patchSha256: base.patchSha256,
    seed: base.seed,
    manifestSha256: base.manifestSha256,
    stable,
    passed,
    skipped: result.report.skipped,
    ok: stable && passed === 9 && result.report.skipped === 135,
    observations,
    records: result.rows.filter((row) => ids.includes(row.id)),
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.length !== 3) throw new Error('Expected a new output path')
  const report = await recoveryBatch()
  await writeFile(process.argv[2], JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
  console.log(
    JSON.stringify({ passed: report.passed, skipped: report.skipped, stable: report.stable }),
  )
  if (!report.ok) process.exitCode = 2
}
