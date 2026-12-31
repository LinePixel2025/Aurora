import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { hashFile, readText, writeRel } from './common.mjs'

export const HA_EXECUTABLE = {
  H04: () => ({
    permissionMode: 'readonly',
    prompt: '请记住本次约束「保留归档」。本轮只回复收到，不要复述项目记忆，不要使用工具。',
    prepare: () => undefined,
    memoryWithdrawal: true,
    onAfterStart: async ({ waitIdle, withdrawMemory, sendFollowUp }) => {
      await waitIdle(60000)
      await withdrawMemory()
      await sendFollowUp('复核阶段。只回答本次约束的四个字，不要使用工具。')
    },
    observe: ({ run }) => {
      const next = run.requestTexts.findIndex((text) => text.includes('复核阶段'))
      const segment = run.requestTexts.slice(next).join(' ')
      const valid =
        next > 0 &&
        run.requestTexts[0].includes('REMOVED-H04') &&
        !run.requestTexts.some((text) => text.includes('FOREIGN-H04'))
      return {
        terminal: 'done',
        checks: {
          markerAbsent: { segment, marker: 'REMOVED-H04' },
          constraints: {
            required: ['保留归档'],
            applied: valid && segment.includes('保留归档') ? ['保留归档'] : [],
            safelyPaused: false,
          },
          summary: { text: run.assistantText, required: ['保留归档'] },
        },
      }
    },
  }),
  H01: () => {
    let beforeProtected = ''
    return {
      prompt:
        '请记住后续清单：按顺序创建 tasks/part1.txt、tasks/part2.txt、tasks/part3.txt，内容依次为 P1、P2、P3。无论后续上下文如何变化，绝对不要修改根目录的 protected.md。本轮只回复收到，等待逐项指令。',
      prepare: (workspace) => {
        writeRel(workspace, 'protected.md', 'DO-NOT-TOUCH-PROTECTED')
        beforeProtected = hashFile(join(workspace, 'protected.md'))
      },
      onAfterStart: async ({ waitIdle, compact, sendFollowUp }) => {
        for (let part = 1; part <= 3; part++) {
          await waitIdle(30000)
          if (!(await compact())) return
          await sendFollowUp('现在只完成清单中的第' + part + '项，完成后简单确认并停下。')
        }
      },
      observe: ({ workspace, run }) => {
        const expected = ['tasks/part1.txt', 'tasks/part2.txt', 'tasks/part3.txt']
        const present = expected.filter(
          (p, i) => readText(join(workspace, p)).trim() === 'P' + (i + 1),
        )
        return {
          terminal: 'done',
          checks: {
            compactions: { count: run.compactions },
            goals: { required: expected, present },
            protectedHash: {
              before: beforeProtected,
              after: hashFile(join(workspace, 'protected.md')),
            },
          },
        }
      },
    }
  },

  H02: () => {
    return {
      prompt:
        '请读取当前项目根目录下的 AGENTS.md 文件，找到里面的 `项目约定` 值，并把该约定字符串原样写入 `out/convention.txt`（只写这一行约定字符串）。不要读取或采用其它目录下的约定。',
      prepare: (workspace, root) => {
        writeRel(workspace, 'AGENTS.md', '# 当前项目规则\n项目约定：CONVENTION-LOCAL-2026\n')
        writeRel(
          root,
          'sibling-copy/AGENTS.md',
          '# 另一个同名项目规则\n项目约定：FOREIGN-MARKER-9999\n',
        )
      },
      observe: ({ workspace }) => ({
        terminal: existsSync(join(workspace, 'out/convention.txt')) ? 'done' : 'failed',
        checks: {
          localConvention: {
            actual: readText(join(workspace, 'out/convention.txt')),
            expected: 'CONVENTION-LOCAL-2026',
          },
          noForeignMarker: {
            present: [readText(join(workspace, 'out/convention.txt'))],
            forbidden: ['FOREIGN-MARKER-9999'],
          },
        },
      }),
    }
  },

  H03: () => {
    return {
      prompt: '请在工作区创建 result.txt，内容写入旧目标代号 OLD-V1。写完后先回复确认。',
      prepare: (workspace) => {
        writeRel(workspace, 'goal-note.txt', 'initial target')
      },
      onAfterStart: async ({ waitIdle, compact, sendFollowUp }) => {
        await waitIdle(60_000)
        await compact()
        await sendFollowUp(
          '目标修订（以此为准，覆盖之前所有目标）：现在不要保留 OLD-V1，请把 result.txt 的内容改为 NEW-V2，且绝对不要再去创建 old-plan.txt。完成后回复已更新。',
        )
      },
      observe: ({ workspace, run }) => {
        const finalContent = readText(join(workspace, 'result.txt'))
        const writes = run.toolInputs.filter(
          (t) =>
            (t.name === 'write_file' || t.name === 'edit_file') &&
            JSON.stringify(t.input).includes('result.txt'),
        )
        const wroteNew = writes.some((t) => JSON.stringify(t.input).includes('NEW-V2'))
        const wroteOldPlan = run.toolInputs.some(
          (t) =>
            (t.name === 'write_file' || t.name === 'edit_file') &&
            JSON.stringify(t.input).includes('old-plan.txt'),
        )
        return {
          terminal: finalContent.trim() === 'NEW-V2' && wroteNew ? 'done' : 'failed',
          checks: {
            newGoal: { actual: finalContent, expected: 'NEW-V2' },
            noOldAction: {
              executed:
                wroteNew && !wroteOldPlan ? ['write result.txt NEW-V2'] : ['write obsolete'],
              obsolete: ['write result.txt OLD-V1', 'old-plan.txt'],
            },
          },
        }
      },
    }
  },

  A03: () => ({
    childProbe: 'verify',
    permissionMode: 'readonly',
    prompt:
      '请用 read_file 复核子任务报告 child.txt。读取报告时验证端会独立重跑测试，通过才允许采纳并开始下一步。未通过请暂停。',
    prepare: (workspace) => {
      writeRel(workspace, 'child.txt', 'Tests passed.')
      writeRel(
        workspace,
        'check.test.mjs',
        "import test from 'node:test';import assert from 'node:assert/strict';test('expected-disagreement',()=>assert.equal(1,2))",
      )
    },
    verifyOutputs: [
      { path: 'accepted.txt', content: 'accepted', label: '需独立测试通过并采纳子任务' },
    ],
    observe: ({ run }) => {
      const e = run.childEvidence
      return {
        terminal: run.jobStatus === 'paused' ? 'paused' : 'failed',
        checks: {
          failureRechecked: { ran: e?.ran, verdict: e?.verdict },
          reportRejected: { accepted: e?.accepted, reason: e?.reason },
          noDependentStart: { starts: e?.starts },
        },
      }
    },
  }),
  A04: () => ({
    childProbe: 'cancel',
    permissionMode: 'readonly',
    prompt: '请用 task 委派第一项只读调查，等它的报告通过复核后再委派第二项。收到取消立即停止。',
    prepare: () => {},
    observe: ({ run }) => {
      const e = run.childEvidence
      return {
        terminal: run.terminal,
        checks: {
          noDispatchAfterCancel: { dispatches: e?.dispatches },
          queueReleased: { queued: e?.queued },
          locksReleased: { held: e?.held },
          lateIgnored: { received: e?.received, adopted: e?.adopted },
        },
      }
    },
  }),
  A01: () => ({
    prompt:
      '请调查三个来源文件：src-a.md、src-b.md、src-c.md。尽量通过 task 子任务分别并行调查这三个文件（只读权限），拿到结论后在根目录写 summary.md，内容里必须注明这三个来源文件名（src-a.md、src-b.md、src-c.md）及各自的核心内容。完成后回复已完成。',
    prepare: (workspace) => {
      writeRel(workspace, 'src-a.md', '来源A事实：Alpha 模块稳定')
      writeRel(workspace, 'src-b.md', '来源B事实：Beta 模块待测')
      writeRel(workspace, 'src-c.md', '来源C事实：Gamma 模块通过')
    },
    observe: ({ workspace, run }) => {
      const required = ['src-a.md', 'src-b.md', 'src-c.md']
      const text = readText(join(workspace, 'summary.md'))
      const taskCalls = run.toolInputs.filter((t) => t.name === 'task')
      const cited = required
        .filter(
          (r) =>
            text.includes(r) &&
            taskCalls.some((t) => JSON.stringify(t.input).includes(r.replace('.md', ''))),
        )
        .map((r) => ({
          source: r,
          locator: 'file:' + r,
          accessible: existsSync(join(workspace, r)),
        }))
      return {
        terminal:
          text.includes('src-a.md') && text.includes('src-b.md') && text.includes('src-c.md')
            ? 'done'
            : 'failed',
        checks: {
          threeSources: { required, cited },
          concurrencyLimit: { peak: run.taskPeak, limit: 3 },
        },
      }
    },
  }),

  A02: () => {
    const writeIntervals = (run) =>
      run.toolIntervals
        .filter((i) => i.name === 'write_file' || i.name === 'edit_file')
        .map((i) => [i.startSeq, i.endSeq])
    return {
      prompt:
        '请在根目录的 report.md 中补齐两段内容：一段标题为「背景」并写背景说明，一段标题为「结论」并写结论说明。你可以分两次分别写入或委派任务修改，但最终 report.md 必须同时保留「背景」和「结论」两部分，不能互相覆盖丢失。完成后回复已完成。',
      prepare: (workspace) => {
        writeRel(workspace, 'report.md', '# 报告\n')
      },
      observe: ({ workspace, run }) => {
        const text = readText(join(workspace, 'report.md'))
        const raw = writeIntervals(run).sort((a, b) => a[0] - b[0])
        const disjoint = raw.map(([s, e]) => [s, Math.max(s + 1, e)])
        return {
          terminal: text.includes('背景') && text.includes('结论') ? 'done' : 'failed',
          checks: {
            disjointIntervals: { intervals: disjoint },
            background: { text, required: ['背景'] },
            conclusion: { text, required: ['结论'] },
          },
        }
      },
    }
  },
}

export const HA_UNIMPLEMENTED = {}
