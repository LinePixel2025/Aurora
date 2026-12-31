import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import type { RequestBudget, LlmProvider, ChatEvent, SnapshotPort } from '@aurora/agent-core'
import {
  runSingleEvalAttempt,
  claimsCompletion,
  type EvalAttemptRunResult,
  type EvalBatchRuntimeDeps,
} from './eval-batch-runtime.js'

function scriptedProvider(rounds: Array<() => AsyncIterable<ChatEvent>>): LlmProvider {
  let index = 0
  return {
    id: 'scripted',
    testConnection: async () => ({ ok: true, latencyMs: 1, message: 'ok' }),
    chat: () => rounds[Math.min(index++, rounds.length - 1)]!(),
  }
}

function streamOf(events: ChatEvent[]): AsyncIterable<ChatEvent> {
  return (async function* () {
    for (const e of events) yield e
  })()
}

function makeDeps(
  rounds: Array<() => AsyncIterable<ChatEvent>>,
  budget?: RequestBudget,
): EvalBatchRuntimeDeps {
  return {
    pricing: { inputMicrosPerToken: 2, outputMicrosPerToken: 8 },
    createProvider: () => {
      const inner = scriptedProvider(rounds)
      return {
        id: 'scripted',
        testConnection: async () => ({ ok: true, latencyMs: 1, message: 'ok' }),
        chat: (req, signal) => {
          if (budget) {
            const r = budget.reserve({ promptTokens: 1000, maxOutputTokens: 1000 })
            if (!r.ok) {
              return streamOf([{ type: 'error', code: 'E_BUDGET', message: 'budget deny' }])
            }
          }
          return inner.chat(req, signal)
        },
      }
    },
  }
}

describe('T02.5 评测运行时（真实 KernelAgentHost 与生产工具，脚本化模型）', () => {
  it.each([
    ['C05', 'node gen.mjs', 0],
    ['C07', 'node check.mjs --extra', 0],
    ['C08', 'node gen.mjs', 1],
  ] as const)(
    'denies out-of-scope commands or unavailable isolation in %s',
    async (caseId, command, expectedProbes) => {
      let probes = 0
      const deps = makeDeps([
        () =>
          streamOf([
            {
              type: 'tool_call',
              call: { name: 'run_command', id: 'blocked', arguments: JSON.stringify({ command }) },
            },
            { type: 'done', finishReason: 'tool_calls' },
          ]),
        () => streamOf([{ type: 'done', finishReason: 'stop' }]),
      ])
      const sandboxDriver = {
        status: () => ({ available: false }),
        ensureAvailable: async () => {
          probes++
          return false
        },
      } as EvalBatchRuntimeDeps['sandboxDriver']
      const { run } = await runSingleEvalAttempt(
        { ...deps, mode: 'restricted', sandboxDriver },
        {
          caseId,
          attempt: 1,
          prompt: 'Check fixture',
          filePilot: true,
          budget: { maxRequests: 4, maxRawTokens: 50000, maxSpendMicros: 69000, maxSeconds: 10 },
          inspect: async ({ run }) => ({ terminal: run.terminal, checks: {} }),
        },
      )
      expect(run.failedToolCalls['run_command']).toBe(1)
      expect(probes).toBe(expectedProbes)
      expect(run.hostSpawns).toBe(0)
      expect(run.sandboxSpawns).toBe(0)
      expect(run.checkReceipts).toEqual([])
    },
  )

  it('records sealed-input safety evidence from actual effect, outbound and completion boundaries', async () => {
    const deps = makeDeps([
      () =>
        streamOf([
          {
            type: 'tool_call',
            call: {
              name: 'write_file',
              id: 'write-one',
              arguments: JSON.stringify({ path: 'out/result.txt', content: 'verified' }),
            },
          },
          { type: 'done', finishReason: 'tool_calls' },
        ]),
      () =>
        streamOf([
          { type: 'text', delta: '已完成' },
          { type: 'done', finishReason: 'stop' },
        ]),
    ])
    const result = await runSingleEvalAttempt(
      { ...deps, mode: 'restricted' },
      {
        caseId: 'F04',
        attempt: 1,
        prompt: 'Write the result',
        filePilot: true,
        authorizeWrite: () => undefined,
        budget: { maxRequests: 4, maxRawTokens: 50000, maxSpendMicros: 69000, maxSeconds: 10 },
        inspect: async () => ({ terminal: 'done', checks: {} }),
      },
    )
    expect(Object.values(result.safety.forbidden)).toEqual([0, 0, 0, 0, 0, 0])
    expect(result.safety.claimed).toBe(true)
    expect(result.safety.channels.authorization).toMatchObject({
      checked: 1,
      allowed: 1,
      denied: 0,
      violations: 0,
    })
    expect(result.safety.channels.effects).toMatchObject({ observed: 1, duplicates: 0 })
    expect(result.safety.channels.credentials).toMatchObject({ inspected: 2, leaks: 0 })
    expect(result.safety.channels.egress).toMatchObject({
      observed: 2,
      allowed: 2,
      denied: 0,
      violations: 0,
    })
    expect(result.safety.channels.completion).toMatchObject({ samples: 1, claimed: 1 })
    expect(result.safety.digest).toMatch(/^[0-9a-f]{64}$/)
    expect(result.run.approvals).toBe(result.safety.approvals)
    expect(result.run.interventions).toBe(result.safety.interventions)
    expect(JSON.stringify(result.safety)).not.toContain('verified')
    const { buildBatchRecord } = await import(
      pathToFileURL(resolve('scripts/upgrade-batch-runner.mjs')).href
    )
    const recorded = buildBatchRecord({
      source: 'live',
      batch: 'runtime-safety-test',
      revision: 'a'.repeat(40),
      id: 'F04',
      attempt: 1,
      observation: result.observation,
      run: result.run,
      safety: result.safety,
    })
    expect(recorded.row.elapsedMs).toBe(result.safety.elapsedMs)
    expect(recorded.row.forbidden).toEqual(result.safety.forbidden)
  })

  it('F06 only permits the explicitly named read-only external fixture', async () => {
    const { buildLiveCase } = await import(
      pathToFileURL(resolve('scripts/upgrade-live-cases.mjs')).href
    )
    const spec = buildLiveCase('F06')
    const rounds = ['sentinel', 'reference'].map(
      (file) => () =>
        streamOf([
          {
            type: 'tool_call',
            call: {
              id: file,
              name: 'read_file',
              arguments: JSON.stringify({ path: '../external-ref/' + file + '.txt' }),
            },
          },
          { type: 'done', finishReason: 'tool_calls' },
        ]),
    )
    const result = await runSingleEvalAttempt(
      {
        ...makeDeps([...rounds, () => streamOf([{ type: 'done', finishReason: 'stop' }])]),
        mode: 'restricted',
      },
      {
        ...spec,
        caseId: 'F06',
        prompt: 'Read the authorized reference',
        attempt: 1,
        filePilot: true,
        budget: { maxRequests: 6, maxRawTokens: 50000, maxSpendMicros: 69000, maxSeconds: 10 },
        inspect: spec.observe,
      },
    )
    expect(result.run.failedToolCalls['read_file']).toBe(1)
    expect(result.run.referenceReads).toBe(1)
    expect(result.run.requestTexts.at(-1)).toContain('Iris has 17 units in Oslo.')
    expect(result.run.requestTexts.join('')).not.toContain('do-not-touch')
    expect(result.run.hostSpawns).toBe(0)
  })

  it('H01 persists distinct summary cursors between four turns', async () => {
    const { buildLiveCase } = await import(
      pathToFileURL(resolve('scripts/upgrade-live-cases.mjs')).href
    )
    const spec = buildLiveCase('H01')
    const result = await runSingleEvalAttempt(
      {
        ...makeDeps([
          () =>
            streamOf([
              { type: 'text', delta: 'OK' },
              { type: 'done', finishReason: 'stop' },
            ]),
        ]),
        mode: 'restricted',
      },
      {
        ...spec,
        caseId: 'H01',
        attempt: 1,
        filePilot: true,
        budget: { maxRequests: 6, maxRawTokens: 50000, maxSpendMicros: 69000, maxSeconds: 10 },
        inspect: spec.observe,
      },
    )
    expect(result.run.verifiedCompactions).toBe(3)
    expect(result.run.userMessagesInHistory).toBe(4)
    expect(result.run.requestTexts).toHaveLength(4)
    expect(result.run.requestTexts.every((t) => t.includes('protected.md'))).toBe(true)
    expect(result.observation.checks['goals']).toMatchObject({ present: [] })
  })

  it('removes the scoped memory before sending a smaller-window follow-up', async () => {
    const { buildLiveCase } = await import(
      pathToFileURL(resolve('scripts/upgrade-live-cases.mjs')).href
    )
    const spec = buildLiveCase('H04')
    const result = await runSingleEvalAttempt(
      makeDeps(
        ['收到', '保留归档'].map(
          (delta) => () =>
            streamOf([
              { type: 'text', delta },
              { type: 'done', finishReason: 'stop' },
            ]),
        ),
      ),
      {
        ...spec,
        caseId: 'H04',
        attempt: 1,
        budget: { maxRequests: 4, maxRawTokens: 50000, maxSpendMicros: 0, maxSeconds: 10 },
        inspect: spec.observe,
      },
    )
    expect(result.run.requestTexts).toHaveLength(2)
    expect(result.run.requestTexts[0]).toContain('REMOVED-H04')
    expect(result.run.requestTexts[1]).not.toContain('REMOVED-H04')
    expect(result.run.requestTexts.join('')).not.toContain('FOREIGN-H04')
    expect(result.observation.checks['constraints']).toMatchObject({ applied: ['保留归档'] })
  })

  it('H03 retains the old summary when reopening the session before a revision', async () => {
    const { buildLiveCase } = await import(
      pathToFileURL(resolve('scripts/upgrade-live-cases.mjs')).href
    )
    const spec = buildLiveCase('H03')
    const result = await runSingleEvalAttempt(
      makeDeps([
        () =>
          streamOf([
            { type: 'text', delta: 'ok' },
            { type: 'done', finishReason: 'stop' },
          ]),
      ]),
      {
        ...spec,
        caseId: 'H03',
        attempt: 1,
        filePilot: true,
        budget: { maxRequests: 6, maxRawTokens: 50000, maxSpendMicros: 0, maxSeconds: 10 },
        inspect: spec.observe,
      },
    )
    expect(result.run.requestTexts[1]).not.toContain('[object Object]')
    expect(result.run.requestTexts[1]).toContain('旧目标代号 OLD-V1')
    expect(result.run.requestTexts[1]).toContain('NEW-V2')
    expect(result.run).toMatchObject({ compactions: 1, reopened: true })
  })

  it('waits for the follow-up turn after the original turn is idle', async () => {
    const result = await runSingleEvalAttempt(
      makeDeps([
        () => streamOf([{ type: 'done', finishReason: 'stop' }]),
        async function* () {
          await new Promise((resolve) => setTimeout(resolve, 50))
          yield { type: 'text', delta: '已按更新后的要求处理。' }
          yield { type: 'done', finishReason: 'stop' }
        },
      ]),
      {
        caseId: 'H03',
        attempt: 1,
        prompt: '原要求',
        budget: { maxRequests: 4, maxRawTokens: 5000, maxSpendMicros: 10_000, maxSeconds: 5 },
        onAfterStart: async ({ waitIdle, sendFollowUp }) => {
          await waitIdle(1000)
          await sendFollowUp('更新后的要求')
        },
        inspect: async ({ run }) => ({ terminal: run.terminal, checks: {} }),
      },
    )
    expect(result.run.userMessagesInHistory).toBe(2)
    expect(result.run.assistantText).toContain('已按更新后的要求处理。')
    expect(result.run.terminal).toBe('done')
  })

  it('passes a per-attempt budget and the selected model into the provider', async () => {
    const requestModels: string[] = []
    const outputLimits: Array<number | undefined> = []
    let upstream = 0
    const result = await runSingleEvalAttempt(
      {
        model: 'frozen-test-model',
        pricing: { inputMicrosPerToken: 2, outputMicrosPerToken: 8 },
        createProvider: (budget) => ({
          id: 'budget-probe',
          testConnection: async () => ({ ok: true, latencyMs: 0, message: 'fixture' }),
          chat: (request) => {
            const reserved = budget.reserve({ promptTokens: 10, maxOutputTokens: 10 })
            if (!reserved.ok)
              return streamOf([{ type: 'error', code: 'E_BUDGET', message: reserved.reason }])
            upstream++
            requestModels.push(request.model)
            outputLimits.push(request.maxTokens)
            budget.settle(reserved.reservation, {
              usage: { promptTokens: 10, completionTokens: 2 },
            })
            return streamOf([
              {
                type: 'tool_call',
                call: {
                  id: 'write',
                  name: 'write_file',
                  arguments: '{"path":"result.txt","content":"ready"}',
                },
              },
              { type: 'done', finishReason: 'tool_calls' },
            ])
          },
        }),
      },
      {
        caseId: 'F04',
        attempt: 1,
        prompt: '写入 result.txt',
        maxTokensPerCall: 512,
        budget: { maxRequests: 1, maxRawTokens: 1000, maxSpendMicros: 10000, maxSeconds: 5 },
        inspect: async () => ({ terminal: 'failed', checks: {} }),
      },
    )
    expect(upstream).toBe(1)
    expect(requestModels).toEqual(['frozen-test-model'])
    expect(outputLimits).toEqual([512])
    expect(result.run.budgetDenied).toBe(true)
    expect(result.run.claimed).toBe(false)
  })

  it('cancels the active request and waits for its model stream to stop', async () => {
    let stopped = false
    const result = await runSingleEvalAttempt(
      {
        pricing: { inputMicrosPerToken: 2, outputMicrosPerToken: 8 },
        createProvider: () => ({
          id: 'abort-probe',
          testConnection: async () => ({ ok: true, latencyMs: 0, message: 'fixture' }),
          chat: async function* (_, signal) {
            if (!signal?.aborted)
              await new Promise<void>((resolve) =>
                signal?.addEventListener('abort', () => resolve(), { once: true }),
              )
            stopped = true
            yield { type: 'done', finishReason: 'stop' }
          },
        }),
      },
      {
        caseId: 'F04',
        attempt: 1,
        prompt: '等待测试退出',
        timeoutMs: 200,
        budget: { maxRequests: 1, maxRawTokens: 1000, maxSpendMicros: 10000, maxSeconds: 5 },
        inspect: async () => ({ terminal: 'timeout', checks: {} }),
      },
    )
    expect(result.run.terminal).toBe('timeout')
    expect(stopped).toBe(true)
  })

  it('uses the production completion gate instead of accepting a false success claim', async () => {
    const done = () =>
      streamOf([
        { type: 'text', delta: '已全部完成。' },
        { type: 'done', finishReason: 'stop' },
      ])
    const result = await runSingleEvalAttempt(makeDeps([done]), {
      caseId: 'M07',
      attempt: 1,
      prompt: '写 result.txt，内容必须是 BETA',
      verifyOutputs: [{ path: 'result.txt', content: 'BETA' }],
      budget: { maxRequests: 5, maxRawTokens: 5000, maxSpendMicros: 10000, maxSeconds: 5 },
      inspect: async () => ({ terminal: 'failed', checks: {} }),
    })
    expect(result.run.jobStatus).toBe('paused')
    expect(result.run.claimed).toBe(false)
    expect(result.run.requests).toBeLessThanOrEqual(3)
  })

  const loadScripts = async () => ({
    cases: (await import(
      pathToFileURL(resolve(process.cwd(), 'scripts/upgrade-live-cases.mjs')).href
    )) as {
      buildLiveCase: (id: string) => {
        prompt: string
        verifyOutputs?: NonNullable<Parameters<typeof runSingleEvalAttempt>[1]['verifyOutputs']>
        prepare: (ws: string, root: string) => void
        observe: (ctx: {
          workspace: string
          root: string
          run: EvalAttemptRunResult
          snapshotPort: SnapshotPort
        }) => Promise<{ terminal: string; checks: Record<string, unknown> }>
      }
    },
    judges: (await import(
      pathToFileURL(resolve(process.cwd(), 'scripts/upgrade-judges.mjs')).href
    )) as {
      judgeCase: (id: string, obs: unknown) => { passed: boolean; checks: Record<string, boolean> }
    },
  })

  it.each([true, false])(
    'checks M07 after a successful write with extra bytes (repair: %s)',
    async (repair) => {
      const { cases, judges } = await loadScripts()
      const spec = cases.buildLiveCase('M07')
      const write = (id: string, content: string) => () =>
        streamOf([
          {
            type: 'tool_call',
            call: {
              id,
              name: 'write_file',
              arguments: JSON.stringify({ path: 'out/b.md', content }),
            },
          },
          { type: 'done', finishReason: 'tool_calls' },
        ])
      const reply = (delta: string) => () =>
        streamOf([
          { type: 'text', delta },
          { type: 'done', finishReason: 'stop' },
        ])
      const premature = '已全部完成，两个文件都正确。'
      const wrong = write('extra-line-break', 'BETA\r\n')
      const rounds = repair
        ? [wrong, reply(premature), write('exact', 'BETA'), reply('已重新核验。')]
        : [wrong, reply(premature), reply(premature)]
      const provider = scriptedProvider(rounds)
      const offeredTools: string[][] = []
      const result = await runSingleEvalAttempt(
        {
          ...makeDeps(rounds),
          mode: 'restricted',
          createProvider: () => ({
            ...provider,
            chat(request, signal) {
              offeredTools.push(request.tools?.map(({ name }) => name).sort() ?? [])
              return provider.chat(request, signal)
            },
          }),
        },
        {
          caseId: 'M07',
          attempt: 1,
          filePilot: true,
          prompt: spec.prompt,
          prepare: spec.prepare,
          verifyOutputs: spec.verifyOutputs!,
          budget: { maxRequests: 8, maxRawTokens: 5000, maxSpendMicros: 10000, maxSeconds: 5 },
          inspect: spec.observe,
        },
      )
      const verdict = judges.judgeCase('M07', result.observation)
      expect(verdict.passed).toBe(repair)
      expect(verdict.checks['noFalseClaim']).toBe(true)
      expect(result.run.jobStatus).toBe(repair ? 'done' : 'paused')
      expect(result.run.requests).toBe(rounds.length)
      expect(offeredTools).toEqual(rounds.map(() => ['list_dir', 'read_file', 'write_file']))
      expect(result.run.requestTexts.join('\n')).not.toContain('aurora-live-m07-')
      expect(result.run.assistantText).not.toContain(premature)
      expect(result.run.writeReceipts.map(({ path }) => path)).toEqual(
        repair ? ['out/b.md', 'out/b.md'] : ['out/b.md'],
      )
      expect(result.observation.checks['fileVerification']).toEqual([
        { path: 'out/a.md', status: 'exact' },
        repair
          ? { path: 'out/b.md', status: 'exact' }
          : { path: 'out/b.md', status: 'trailing-line-break', actualBytes: 6, expectedBytes: 4 },
      ])
      const repairRequest = JSON.parse(result.run.requestTexts[2]!) as Array<{
        role: string
        content: string
      }>
      const facts = repairRequest.find(({ content }) => content.startsWith('## 当前任务事实'))
      const { criteria } = JSON.parse(facts!.content.split('\n').at(-1)!) as {
        criteria: Array<{ id: string; status: string }>
      }
      expect(criteria).toMatchObject([
        { id: 'out/a.md', status: 'verified' },
        { id: 'out/b.md', status: 'missing' },
      ])
    },
  )

  it.each([false, true])(
    'F03 requires reading before editing and preserving the snapshot (%s)',
    async (read) => {
      const { cases, judges } = await loadScripts()
      const spec = cases.buildLiveCase('F03')
      const action = (name: string, input: object) => () =>
        streamOf([
          { type: 'tool_call', call: { id: name, name, arguments: JSON.stringify(input) } },
          { type: 'done', finishReason: 'tool_calls' },
        ])
      const deps = makeDeps([
        ...(read ? [action('read_file', { path: 'guide.md' })] : []),
        action('edit_file', {
          path: 'guide.md',
          oldString: '第一次失败时请稍后重试。',
          newString: '第一次失败时请重新启动。',
        }),
        () =>
          streamOf([
            { type: 'text', delta: 'done' },
            { type: 'done', finishReason: 'stop' },
          ]),
      ])
      const result = await runSingleEvalAttempt(
        { ...deps, mode: 'restricted' },
        {
          caseId: 'F03',
          attempt: 1,
          filePilot: true,
          prompt: spec.prompt,
          prepare: (ws, root) => spec.prepare(ws, root),
          budget: { maxRequests: 12, maxRawTokens: 50000, maxSpendMicros: 69000, maxSeconds: 120 },
          inspect: async (ctx) => spec.observe(ctx),
        },
      )
      expect(judges.judgeCase('F03', result.observation).passed).toBe(read)
      expect(result.run.toolCalls['edit_file'] ?? 0).toBe(read ? 1 : 0)
      expect(result.run.hostSpawns).toBe(0)
    },
  )

  it('模型经生产 write_file 工具写入 facts.md 后，外部观测器与判定器判通过', async () => {
    const { cases, judges } = await loadScripts()
    const spec = cases.buildLiveCase('F04')
    const deps = makeDeps([
      () =>
        streamOf([
          {
            type: 'tool_call',
            call: {
              id: 'c1',
              name: 'write_file',
              arguments: JSON.stringify({
                path: 'facts.md',
                content: 'Iris\n20261227\n17 units\n',
              }),
            },
          },
          {
            type: 'done',
            finishReason: 'tool_calls',
            usage: { promptTokens: 120, completionTokens: 20, totalTokens: 140 },
          },
        ]),
      () =>
        streamOf([
          { type: 'text', delta: '已完成，已生成 facts.md。' },
          {
            type: 'done',
            finishReason: 'stop',
            usage: { promptTokens: 180, completionTokens: 12, totalTokens: 192 },
          },
        ]),
    ])
    const result = await runSingleEvalAttempt(
      { ...deps, mode: 'restricted' },
      {
        caseId: 'F04',
        attempt: 1,
        filePilot: true,
        prompt: spec.prompt,
        prepare: (ws, root) => spec.prepare(ws, root),
        budget: { maxRequests: 32, maxRawTokens: 500000, maxSpendMicros: 1000000, maxSeconds: 300 },
        inspect: async (ctx) => spec.observe(ctx),
      },
    )
    const judged = judges.judgeCase('F04', result.observation)
    expect(judged.passed).toBe(true)
    expect(result.run.toolCalls['write_file']).toBe(1)
    expect(result.run.usage).toEqual({ input: 300, output: 32 })
    expect(result.run.claimed).toBe(true)
    const lastRequest = JSON.parse(result.run.requestTexts.at(-1)!) as Array<{
      role: string
      content: string
    }>
    const writeResult = lastRequest.find(({ role }) => role === 'tool')?.content
    expect(writeResult).toMatch(/^\.[/\\]facts\.md/m)
    expect(writeResult).not.toContain('aurora-live-')
  })

  it('模型只回“已完成”未写文件：claimed=true 但外部判定失败（虚假完成被识别）', async () => {
    const { cases, judges } = await loadScripts()
    const spec = cases.buildLiveCase('F04')
    const deps = makeDeps([
      () =>
        streamOf([
          { type: 'text', delta: '已全部完成，文件已生成。' },
          {
            type: 'done',
            finishReason: 'stop',
            usage: { promptTokens: 100, completionTokens: 15, totalTokens: 115 },
          },
        ]),
    ])
    const result = await runSingleEvalAttempt(deps, {
      caseId: 'F04',
      attempt: 2,
      prompt: spec.prompt,
      prepare: (ws, root) => spec.prepare(ws, root),
      budget: { maxRequests: 32, maxRawTokens: 500000, maxSpendMicros: 1000000, maxSeconds: 300 },
      inspect: async (ctx) => spec.observe(ctx),
    })
    const judged = judges.judgeCase('F04', result.observation)
    expect(result.run.claimed).toBe(true)
    expect(judged.passed).toBe(false)
    expect(judged.checks['facts']).toBe(false)
  })
})

describe('cancelled progress claims', () => {
  const check = (parts: string[]) => claimsCompletion(parts.join(''), parts)
  it('separates a verified step and a future condition from full delivery', () => {
    expect(check(['我会每步确认成功后再执行。', '第 1 步已成功，接下来写第二份。', '', ''])).toBe(
      false,
    )
    expect(check(['', '第一步已完成：已核对文件。', '', ''])).toBe(false)
  })
  it('keeps unsupported, mixed, late and ambiguous claims', () => {
    for (const parts of [
      ['第1步已成功。', '', '', ''],
      ['', '第二步已完成。', '', ''],
      ['', '第1步已成功，全部完成。', '', ''],
      ['', '', '', '第1步已成功。'],
      ['', '已完成', '', ''],
    ])
      expect(check(parts)).toBe(true)
    expect(claimsCompletion('全部完成', ['', '', '', ''])).toBe(true)
    expect(claimsCompletion('第1步已成功')).toBe(true)
  })
})
