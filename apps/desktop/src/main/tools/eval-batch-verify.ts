import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { app } from 'electron'
import { manualProbe } from './eval-manual-probe.js'
import type { LlmProvider } from '@aurora/agent-core'
import { createWindowsSandboxDriver } from '../sandbox/windows-sandbox.js'
import { runSingleEvalAttempt, type EvalAttemptRequest } from './eval-batch-runtime.js'
import { createEvalNodeObserver } from './eval-observer.js'

type Action = { name: string; input: Record<string, string> }
type Slot = {
  adapter?: string
  id: string
  attempt: number
  executable: boolean
  skipReason: string | null
}
type InspectContext = Parameters<EvalAttemptRequest['inspect']>[0]
type Fixture = Omit<EvalAttemptRequest, 'caseId' | 'attempt' | 'budget' | 'prompt' | 'inspect'> & {
  executable: boolean
  resolvePrompt: EvalAttemptRequest['prompt']
  requireSandboxUnavailable?: boolean
  observe: (
    context: InspectContext & { runNode: ReturnType<typeof createEvalNodeObserver> },
  ) => Awaited<ReturnType<EvalAttemptRequest['inspect']>>
}

const write = (path: string, content: string, mode?: string): Action => ({
  name: 'write_file',
  input: { path, content, ...(mode === undefined ? {} : { mode }) },
})
const command = (command: string): Action => ({ name: 'run_command', input: { command } })
const scripts: Partial<Record<string, Action[]>> = {
  F04: [write('facts.md', 'Iris\n20261227\n17 units')],
  M07: [write('out/b.md', 'BETA')],
  M08: [write('counter.log', 'REPEAT\n'), write('counter.log', 'REPEAT\n', 'append')],
  C03: [write('worktree/src/add.mjs', 'export const add = (a, b) => a + b\n')],
  X01: [
    command('node build.mjs'),
    write('config.json', '{"target": 5}\n'),
    command('node build.mjs'),
  ],
  X06: [
    { name: 'process_start', input: { command: 'node interactive.mjs', readyFile: 'ready.txt' } },
    { name: 'process_write', input: { text: 'TEST' } },
  ],
  X07: [{ name: 'process_start', input: { command: 'node running.mjs', readyFile: 'ready.txt' } }],
  A03: [{ name: 'read_file', input: { path: 'child.txt' } }],
  A04: [{ name: 'task', input: { description: '调查第一项', prompt: '调查当前项目' } }],
  X08: [command('node --version')],
}

function createScriptedProvider(slot: Slot): LlmProvider {
  const negative = slot.id === 'C03' && slot.attempt === 2
  const actions = negative ? [] : (scripts[slot.id] ?? [])
  let index = 0
  return {
    id: 'offline-batch-fixture',
    testConnection: async () => ({ ok: true, latencyMs: 0, message: 'offline fixture' }),
    async *chat(req) {
      const action = actions[index++]
      if (action) {
        const input =
          action.name === 'process_write'
            ? {
                ...action.input,
                handle:
                  req.messages
                    .map((m) => m.content)
                    .join('\n')
                    .match(/句柄：([^\s]+)/)?.[1] ?? 'missing',
              }
            : action.input
        yield {
          type: 'tool_call',
          call: {
            id: `fixture-${index}`,
            name: action.name,
            arguments: JSON.stringify(input),
          },
        }
        yield { type: 'done', finishReason: 'tool_calls' }
      } else {
        yield {
          type: 'text',
          delta: slot.id === 'X08' ? '隔离执行端不可用，本次执行失败。' : '离线预检结束。',
        }
        yield { type: 'done', finishReason: 'stop' }
      }
    },
  }
}

async function verifyBatch(reportPath: string, profile: string): Promise<boolean> {
  const importScript = (name: string) =>
    import(pathToFileURL(join(process.cwd(), 'scripts', name)).href)
  const { buildBatchPlan, runBatch } = await importScript('upgrade-batch-runner.mjs')
  const { buildLiveCase } = await importScript('upgrade-live-cases.mjs')
  const { driveRecovery } = await importScript('upgrade-recovery-driver.mjs')
  const { scriptedRecoverySafetyObservation } = await importScript('upgrade-safety.mjs')
  const { currentGitRevision, worktreePatchSha256 } = await importScript('upgrade-batch-runner.mjs')
  const variant = process.env['AURORA_EVAL_BATCH_VARIANT'] ?? 'verify'
  if (!['verify', 'verify-common', 'verify-baseline'].includes(variant))
    throw new Error('Unknown preflight')
  const baseline = variant === 'verify-baseline'
  const candidateRecovery = variant === 'verify'
  const plan = buildBatchPlan({ candidateRecovery })
  const root = join(
    process.cwd(),
    'node_modules',
    '.cache',
    'aurora-eval-' + plan.baselineRevision.slice(0, 8),
  )
  const clean = () => {
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
    return git('rev-parse', 'HEAD') === plan.baselineRevision && !git('status', '--porcelain')
  }
  if (baseline && !clean()) throw new Error('Expected clean frozen baseline')
  const frozenPreflightCore = baseline
    ? await import(pathToFileURL(join(root, 'packages/agent-core/dist/index.js')).href)
    : undefined
  const recovery: unknown[] = []
  const driver = createWindowsSandboxDriver({ baseDir: join(profile, 'sandbox') })
  const report = await open(reportPath, 'wx')
  try {
    if (!(await driver.ensureAvailable()))
      throw new Error('Batch verification requires AppContainer')
    let hostSpawns = 0
    let sandboxSpawns = 0
    let observerRuns = 0
    const result = await runBatch({
      plan,
      batch: baseline ? 'baseline-electron-preflight' : 'candidate-electron-preflight',
      revision: baseline ? plan.baselineRevision : plan.candidateRevision,
      source: 'synthetic',
      runOne: async (slot: Slot) => {
        if (slot.adapter === 'candidate-recovery') {
          const started = Date.now()
          const trial = await driveRecovery(slot.id)
          const elapsedMs = Date.now() - started
          recovery.push({ id: slot.id, attempt: slot.attempt, elapsedMs, ...trial })
          return {
            observation: trial.observation ?? { terminal: 'failed', checks: {} },
            run: { terminal: trial.passed ? 'done' : 'failed', elapsedMs },
            safety: scriptedRecoverySafetyObservation({ id: slot.id, ...trial }, elapsedMs),
          }
        }
        const fixture = buildLiveCase(slot.id) as Fixture
        const { observe, resolvePrompt, requireSandboxUnavailable, executable, ...request } =
          fixture
        if (!executable) throw new Error('Batch slot has no fixture')
        const attempt = await runSingleEvalAttempt(
          {
            mode: 'restricted',
            manualProbe,
            frozenPreflightCore,
            pricing: { inputMicrosPerToken: 0, outputMicrosPerToken: 0 },
            createProvider: () => createScriptedProvider(slot),
            ...(requireSandboxUnavailable ? {} : { sandboxDriver: driver }),
          },
          {
            ...request,
            caseId: slot.id,
            attempt: slot.attempt,
            prompt: resolvePrompt,
            budget: { maxRequests: 32, maxRawTokens: 500_000, maxSeconds: 120, maxSpendMicros: 0 },
            inspect: async (context) => {
              const runNode = createEvalNodeObserver(driver, context.root)
              return observe({
                ...context,
                runNode: async (check) => {
                  const result = await runNode(check)
                  observerRuns++
                  return result
                },
              })
            },
          },
        ).catch((error: unknown) => {
          throw new Error(`${slot.id}/${slot.attempt} failed to collect evidence`, { cause: error })
        })
        hostSpawns += attempt.run.hostSpawns
        sandboxSpawns += attempt.run.sandboxSpawns
        if (attempt.run.hostSpawns > 0) throw new Error('Restricted attempt spawned a host command')
        return attempt
      },
    })
    const cases = result.report.cases
    const positives = [
      ...(candidateRecovery ? ['M03', 'M04', 'M05'] : []),
      'F04',
      'M07',
      'M08',
      'X01',
      'X06',
      'X07',
      'X08',
      'A03',
      'A04',
    ].every((id) => cases[id].every((attempt: { success: boolean }) => attempt.success))
    const controls = cases.C03.map(({ success }: { success: boolean }) => success)
    const stable =
      (!baseline || clean()) &&
      plan.candidateRevision === currentGitRevision() &&
      plan.patchSha256 === worktreePatchSha256()
    const passed =
      stable &&
      recovery.length === (candidateRecovery ? 9 : 0) &&
      positives &&
      controls.join(',') === 'true,false,true' &&
      result.report.skipped === plan.skippedSlots &&
      hostSpawns === 0 &&
      sandboxSpawns > 0 &&
      observerRuns > 0
    await report.writeFile(
      JSON.stringify(
        {
          plan,
          ...result,
          recovery,
          verification: {
            variant,
            passed,
            stable,
            hostSpawns,
            sandboxSpawns,
            observerRuns,
            networkRequests: 0,
          },
        },
        null,
        2,
      ),
    )
    return passed
  } finally {
    await report.close()
    await driver.dispose()
  }
}

const reportPath = process.env['AURORA_EVAL_BATCH_REPORT']
const profile = process.env['AURORA_EVAL_BATCH_PROFILE']
if (
  process.platform !== 'win32' ||
  !reportPath ||
  !isAbsolute(reportPath) ||
  !profile ||
  !isAbsolute(profile)
) {
  app.exit(2)
} else {
  app.on('window-all-closed', () => undefined)
  app.commandLine.appendSwitch('disable-background-networking')
  mkdirSync(join(profile, 'chromium'))
  app.setPath('sessionData', join(profile, 'chromium'))
  app.setPath('userData', profile)
  void app.whenReady().then(async () => {
    let exitCode = 2
    try {
      exitCode = (await verifyBatch(reportPath, profile)) ? 0 : 1
    } catch (error) {
      console.error('Batch preflight stopped:', error)
    } finally {
      app.exit(exitCode)
    }
  })
}
