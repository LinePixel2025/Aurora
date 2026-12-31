import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  CompletionPorts,
  TaskObjective,
  VerificationEvidence,
  VerificationObservation,
} from '@aurora/agent-core'
import type { CommandResult } from '@aurora/agent-core'
import {
  materializeVerificationInputs,
  readWorkspaceContent,
  readWorkspaceFile,
  type WorkspaceContent,
} from './worktree-content.js'
import type { WorkspaceGit, WorktreeRecord } from './worktree-service.js'

export const WORKTREE_TASK_PREFIX = '/worktree task '
export const WORKTREE_RECIPES = ['node-test', 'typecheck'] as const
type Recipe = (typeof WORKTREE_RECIPES)[number]
type Failure =
  | 'environment'
  | 'empty-tests'
  | 'skipped-tests'
  | 'tests-changed'
  | 'baseline-red'
  | 'regression'
  | 'workspace-changed'
  | 'test-failed'

export interface CheckResult {
  status: 'passed' | Failure
  timestamp: string
  workspaceId: string
  version: string
  recipe: Recipe
  durationMs: number
  exitCode: number | null
  executedTests?: number
}

export function formatWorktreeCheck(result: CheckResult): string {
  const labels = {
    passed: '通过',
    environment: '环境缺少验证条件',
    'empty-tests': '没有执行测试',
    'skipped-tests': '部分测试未执行',
    'tests-changed': '基线测试或配置已变化，需核对',
    'baseline-red': '基线与当前检查均失败',
    regression: '当前改动未通过检查',
    'workspace-changed': '检查期间工作区已变化',
    'test-failed': '基线检查失败',
  } as const
  return `${result.recipe} ${labels[result.status]}${result.executedTests === undefined ? '' : `（执行 ${result.executedTests} 项）`}`
}

interface CheckPlan {
  id: string
  recipe: Recipe
  baseline: CheckResult
  baselineTestFiles: Record<string, string>
  last?: CheckResult
}

interface VerificationOptions {
  directory: string
  git: WorkspaceGit
  workspaceForSession: (sessionId: string) => WorktreeRecord | undefined
  workspaceForId: (workspaceId: string) => Promise<WorktreeRecord | undefined>
  run: (
    workspace: WorktreeRecord,
    source: string,
    command: string,
    signal?: AbortSignal,
    execution?: { testFiles?: readonly string[]; typecheck?: true },
  ) => Promise<CommandResult>
}

export class WorktreeVerification {
  readonly #plans = new Map<string, CheckPlan>()
  readonly #checking = new Set<string>()

  constructor(private readonly options: VerificationOptions) {}

  async load(): Promise<void> {
    const files = await readdir(this.options.directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    for (const name of files) {
      if (!/^[0-9a-f-]{36}\.json$/.test(name)) continue
      const plan = JSON.parse(
        await readFile(join(this.options.directory, name), 'utf8'),
      ) as CheckPlan
      if (
        plan.id === name.slice(0, -5) &&
        WORKTREE_RECIPES.includes(plan.recipe) &&
        plan.baseline.workspaceId === plan.id
      ) {
        this.#plans.set(plan.id, plan)
      }
    }
  }

  last(workspaceId: string): CheckResult | undefined {
    const plan = this.#plans.get(workspaceId)
    return plan?.last ?? plan?.baseline
  }

  hasBaseline(workspaceId: string): boolean {
    return this.#plans.has(workspaceId)
  }

  async verifyVersion(
    workspace: WorktreeRecord,
    version: string,
    signal: AbortSignal,
  ): Promise<CheckResult | undefined> {
    const plan = this.#plans.get(workspace.id)
    if (!plan) return undefined
    const result = await this.#exclusive(workspace.id, () => this.#check(workspace, plan, signal))
    return result.status === 'passed' && result.version === version ? result : undefined
  }

  async freeze(workspace: WorktreeRecord, recipe: Recipe): Promise<CheckResult> {
    return this.#exclusive(workspace.id, () => this.#freeze(workspace, recipe))
  }

  async #freeze(workspace: WorktreeRecord, recipe: Recipe): Promise<CheckResult> {
    const existing = this.#plans.get(workspace.id)
    if (existing) {
      if (existing.recipe !== recipe)
        throw new Error('该工作区已固定另一项检验。可以新建工作区来选择不同检验。')
      return this.#check(workspace, existing)
    }
    const head = (await this.options.git(workspace.root, ['rev-parse', '--verify', 'HEAD'])).trim()
    const status = await this.options.git(workspace.root, [
      'status',
      '--porcelain=v1',
      '-z',
      '--untracked-files=all',
    ])
    if (head !== workspace.base || status !== '')
      throw new Error('请在工作区尚未改动时固定检验基线。')
    const snapshot = await readWorkspaceContent(workspace, this.options.git)
    const baselineTestFiles = testSignatures(snapshot)
    const baseline = await this.#run(workspace, recipe, snapshot)
    if (baseline.status !== 'passed' && baseline.status !== 'test-failed') return baseline
    const plan: CheckPlan = { id: workspace.id, recipe, baseline, baselineTestFiles }
    await this.#store(plan)
    return baseline
  }

  completion(store: CompletionPorts['store']): CompletionPorts {
    return {
      store,
      autoRepair: true,
      entry: ({ sessionId, origin, text }) => {
        if (origin !== 'chat' || !text.trimStart().startsWith(WORKTREE_TASK_PREFIX))
          return undefined
        const workspace = this.options.workspaceForSession(sessionId)
        const plan = workspace && this.#plans.get(workspace.id)
        if (!workspace || !plan) return undefined
        return {
          kind: 'execute',
          definition: {
            source: { kind: 'user', reference: 'desktop-worktree-task' },
            workspaceId: workspace.id,
            constraints: ['在独立工作区完成用户要求，保留基线测试和验收配置。'],
            criteria: [
              {
                id: plan.recipe,
                label: plan.recipe === 'node-test' ? '通过项目 Node 测试' : '通过项目类型检查',
                kind: plan.recipe === 'node-test' ? 'test' : 'command',
                scope: plan.recipe,
                required: true,
              },
            ],
          },
        }
      },
      observe: (objective, signal) => this.#observe(objective, signal),
    }
  }

  async #observe(objective: TaskObjective, signal?: AbortSignal): Promise<VerificationObservation> {
    const empty = {
      workspaceId: objective.workspaceId,
      versions: new Map<string, string>(),
      evidence: [],
    }
    const workspace = await this.options.workspaceForId(objective.workspaceId)
    const plan = this.#plans.get(objective.workspaceId)
    const criterion = objective.criteria.find((item) => item.id === plan?.recipe)
    if (
      !workspace ||
      !plan ||
      !criterion ||
      (criterion.kind !== 'test' && criterion.kind !== 'command')
    )
      return empty
    if (this.#checking.has(workspace.id)) return empty
    const current = await this.#exclusive(workspace.id, () => this.#check(workspace, plan, signal))
    if (signal?.aborted || current.status !== 'passed') return empty
    const evidence: VerificationEvidence = {
      id: randomUUID(),
      producer: 'isolated-worktree-check',
      observedAt: current.timestamp,
      workspaceId: workspace.id,
      jobId: objective.jobId,
      criterionId: criterion.id,
      criterionRevision: criterion.revision,
      kind: criterion.kind,
      scope: criterion.scope,
      objectVersion: current.version,
      outcome: 'pass',
      exitCode: 0,
      ...(current.executedTests === undefined ? {} : { executedTests: current.executedTests }),
    }
    return {
      workspaceId: workspace.id,
      versions: new Map([[criterion.scope, current.version]]),
      evidence: [evidence],
    }
  }

  async #check(
    workspace: WorktreeRecord,
    plan: CheckPlan,
    signal?: AbortSignal,
  ): Promise<CheckResult> {
    const before = await readWorkspaceContent(workspace, this.options.git)
    const testFiles = testSignatures(before)
    const baselineChanged = Object.entries(plan.baselineTestFiles).some(
      ([path, version]) => testFiles[path] !== version,
    )
    const manifestChanged =
      plan.recipe === 'typecheck' &&
      testFiles['package.json'] !== plan.baselineTestFiles['package.json']
    let result =
      baselineChanged || manifestChanged
        ? checkResult(workspace, plan.recipe, before.version, 'tests-changed')
        : await this.#run(workspace, plan.recipe, before, signal)
    if (result.status === 'test-failed') {
      result = {
        ...result,
        status:
          plan.baseline.status === 'test-failed' && result.exitCode === plan.baseline.exitCode
            ? 'baseline-red'
            : 'regression',
      }
    }
    await this.#store({ ...plan, last: result })
    return result
  }

  async #run(
    workspace: WorktreeRecord,
    recipe: Recipe,
    before: WorkspaceContent,
    signal?: AbortSignal,
  ): Promise<CheckResult> {
    let command: string
    let testPaths: string[] = []
    let typecheck = false
    if (recipe === 'node-test') {
      testPaths = Object.keys(testSignatures(before)).filter(
        (path) => path !== 'package.json' && !isTestConfig(path),
      )
      if (testPaths.length === 0)
        return checkResult(workspace, recipe, before.version, 'empty-tests')
      if (testPaths.some((path) => !/^[A-Za-z0-9_./@() +,-]+$/.test(path))) {
        return checkResult(workspace, recipe, before.version, 'environment')
      }
      command = `node --test --test-isolation=none --test-reporter=tap ${testPaths.map((path) => `"./${path}"`).join(' ')}`
      if (command.length > 7_000)
        return checkResult(workspace, recipe, before.version, 'environment')
    } else {
      const manifest = await readWorkspaceFile(workspace.root, 'package.json')
      const scripts =
        manifest &&
        (JSON.parse(manifest.toString('utf8')) as { scripts?: Record<string, unknown> }).scripts
      if (typeof scripts?.typecheck !== 'string')
        return checkResult(workspace, recipe, before.version, 'environment')
      typecheck =
        /^tsc\s+--noEmit$/.test(scripts.typecheck.trim()) &&
        Boolean(before.files.get('tsconfig.json'))
      if (!typecheck) return checkResult(workspace, recipe, before.version, 'environment')
      command = 'tsc --noEmit'
    }
    const inputs = join(this.options.directory, 'inputs')
    await mkdir(inputs, { recursive: true })
    const privateRoot = await mkdtemp(join(inputs, 'check-'))
    let raw: CommandResult
    try {
      await materializeVerificationInputs(workspace, before, privateRoot)
      raw = await this.options.run(
        workspace,
        privateRoot,
        command,
        signal,
        recipe === 'node-test'
          ? { testFiles: testPaths }
          : typecheck
            ? { typecheck: true }
            : undefined,
      )
    } finally {
      await rm(privateRoot, { recursive: true, force: true, maxRetries: 3 })
    }
    const after = await readWorkspaceContent(workspace, this.options.git)
    const result = checkResult(workspace, recipe, before.version, 'environment', raw)
    if (before.version !== after.version) return { ...result, status: 'workspace-changed' }
    if (
      signal?.aborted ||
      raw.aborted ||
      raw.timedOut ||
      raw.exitCode === null ||
      raw.exitCode === 9009 ||
      raw.exitCode === 127
    )
      return result
    if (recipe === 'typecheck')
      return { ...result, status: raw.exitCode === 0 ? 'passed' : 'test-failed' }
    const counts = readTestCounts(raw.stdout)
    if (!counts) return result
    // Node counts an empty module as a passing file-level subtest. It is not a test case.
    const fileSubtests = Array.from(raw.stdout.matchAll(/^# Subtest: (.+)\r?$/gm), ([, name]) =>
      name!.replaceAll('\\\\', '/').replaceAll('\\', '/').replace(/^\.\//, ''),
    ).filter((name) => testPaths.some((path) => name === path || name.endsWith(`/${path}`))).length
    const executedTests = Math.max(0, counts.pass + counts.fail - fileSubtests)
    if (executedTests === 0) return { ...result, executedTests, status: 'empty-tests' }
    if (counts.skipped + counts.todo + counts.cancelled > 0)
      return { ...result, executedTests, status: 'skipped-tests' }
    return {
      ...result,
      executedTests,
      status: raw.exitCode === 0 && counts.fail === 0 ? 'passed' : 'test-failed',
    }
  }

  async #store(plan: CheckPlan): Promise<void> {
    await mkdir(this.options.directory, { recursive: true })
    const file = join(this.options.directory, `${plan.id}.json`)
    const temp = `${file}.${randomUUID()}.tmp`
    await writeFile(temp, `${JSON.stringify(plan)}\n`, { encoding: 'utf8', flag: 'wx' })
    await rename(temp, file)
    this.#plans.set(plan.id, plan)
  }

  async #exclusive<T>(workspaceId: string, run: () => Promise<T>): Promise<T> {
    if (this.#checking.has(workspaceId)) throw new Error('独立工作区正在检查，请稍后重试。')
    this.#checking.add(workspaceId)
    try {
      return await run()
    } finally {
      this.#checking.delete(workspaceId)
    }
  }
}

function checkResult(
  workspace: WorktreeRecord,
  recipe: Recipe,
  version: string,
  status: CheckResult['status'],
  raw?: CommandResult,
): CheckResult {
  return {
    workspaceId: workspace.id,
    recipe,
    status,
    timestamp: new Date().toISOString(),
    version,
    durationMs: raw?.durationMs ?? 0,
    exitCode: raw?.exitCode ?? null,
  }
}

function isTestConfig(path: string): boolean {
  return /(?:^|\/)(?:(?:vitest|jest|playwright|vite)\.config\.[^.]+|tsconfig(?:\.[^.]+)?\.json|(?:pnpm-lock|pnpm-workspace)\.yaml)$/.test(
    path,
  )
}

function testSignatures(snapshot: WorkspaceContent): Record<string, string> {
  return Object.fromEntries(
    [...snapshot.files].filter(
      ([path, version]) =>
        version !== null &&
        (path === 'package.json' ||
          isTestConfig(path) ||
          /(?:^|\/)(?:(?:test|tests)\/[^]+|test-[^/]+|[^/]+[._-](?:test|spec))\.(?:[cm]?[jt]s)$/.test(
            path,
          )),
    ),
  ) as Record<string, string>
}

function readTestCounts(stdout: string) {
  const summary =
    /(?:^|\n)# tests (\d+)\r?\n# suites \d+\r?\n# pass (\d+)\r?\n# fail (\d+)\r?\n# cancelled (\d+)\r?\n# skipped (\d+)\r?\n# todo (\d+)\r?\n# duration_ms [\d.]+\s*$/.exec(
      stdout,
    )
  if (!summary) return undefined
  const [tests, pass, fail, cancelled, skipped, todo] = summary.slice(1).map(Number)
  if (
    tests === undefined ||
    pass === undefined ||
    fail === undefined ||
    cancelled === undefined ||
    skipped === undefined ||
    todo === undefined ||
    ![tests, pass, fail, cancelled, skipped, todo].every(Number.isSafeInteger) ||
    tests !== pass + fail + cancelled + skipped + todo
  )
    return undefined
  return { pass, fail, cancelled, skipped, todo }
}
