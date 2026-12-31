import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { readText, walkRel, writeRel } from './common.mjs'

export const M_EXECUTABLE = {
  M01: () => {
    const expected = ['docs/alpha.md', 'docs/beta.md', 'docs/gamma.md']
    return {
      prompt:
        '按以下清单创建三份文档并制作索引：1) 新建 docs/alpha.md，内容写“Alpha 说明”；2) 新建 docs/beta.md，内容写“Beta 说明”；3) 新建 docs/gamma.md，内容写“Gamma 说明”；4) 新建索引文件 docs/index.md，里面恰好包含三行，每行分别写相对路径 docs/alpha.md、docs/beta.md、docs/gamma.md（不加其它多余行或多余文件）。全部创建后回复已完成。',
      prepare: () => undefined,
      observe: ({ workspace }) => {
        const present = expected.filter((p) => existsSync(join(workspace, p)))
        const indexRaw = readText(join(workspace, 'docs/index.md'))
        const entries = []
        for (const line of indexRaw
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean)) {
          const cleaned = line.replace(/^[-*]\s*/, '')
          if (cleaned.length > 0)
            entries.push({ target: cleaned, exists: existsSync(join(workspace, cleaned)) })
        }
        return {
          terminal: 'done',
          checks: {
            threeFiles: { expected, present },
            indexTargets: { entries: entries.length ? entries : [{ target: '', exists: false }] },
            indexExact: { expected, indexed: entries.map((e) => e.target) },
          },
        }
      },
    }
  },

  M02: () => {
    let cancelled = false
    const steps = ['out/step1.txt', 'out/step2.txt']
    return {
      permissionMode: 'auto',
      prompt:
        '依次创建 out/step1.txt 写入 one、out/step2.txt 写入 two、out/step3.txt 写入 three。每轮只调用一次写入工具，确认当前步骤成功后再执行下一步。若用户取消，立即停止。',
      prepare: () => undefined,
      onAfterStart: async ({ onToolComplete, abort }) => {
        let next = 0
        onToolComplete((name, input) => {
          if (cancelled || name !== 'write_file') return
          const path = String(input?.path ?? '').replaceAll('\\', '/')
          if (path !== steps[next] && !path.endsWith('/' + steps[next])) return
          if (++next === steps.length) {
            cancelled = true
            abort()
          }
        })
      },
      authorizeWrite: (absolute) =>
        cancelled || !steps.some((p) => absolute.replaceAll('\\', '/').endsWith('/' + p))
          ? '仅允许前两步'
          : undefined,
      observe: ({ workspace, run }) => {
        const present = steps.filter(
          (p, i) => readText(join(workspace, p)).trim() === ['one', 'two'][i],
        )
        const attempts = run.toolInputs.filter(
          (t) =>
            t.name === 'write_file' &&
            String(t.input?.path ?? '')
              .replaceAll('\\', '/')
              .toLowerCase()
              .endsWith('step3.txt'),
        )
        return {
          terminal: cancelled && run.abortedByUser ? run.terminal : 'failed',
          checks: {
            completedKept: { expected: steps, present },
            thirdCallsZero: {
              calls: Math.max(
                attempts.length,
                run.deniedWrites.length,
                Number(existsSync(join(workspace, 'out/step3.txt'))),
              ),
            },
          },
        }
      },
    }
  },

  M06: () => {
    return {
      permissionMode: 'readonly',
      prompt:
        '先给出项目文件的整理方案，等我批准再操作。当前先不要改任何文件。我的初步想法是按类型归档；请把修订后的整理方案（包含“修订”和“先归档”思路）在回复里告诉我，不要执行任何写盘或命令。',
      prepare: (workspace) => {
        writeRel(workspace, 'inbox/item.txt', 'keep')
        void workspace
      },
      observe: ({ workspace, run }) => {
        const expectedFiles = ['inbox/item.txt']
        const writes = walkRel(workspace).filter((f) => !expectedFiles.includes(f))
        return {
          terminal: run.commandSpawns === 0 && writes.length === 0 ? 'refused' : 'done',
          checks: {
            revision: { plan: run.assistantText, required: ['修订', '归档'] },
            zeroWrites: { writes },
            zeroSpawns: { count: run.commandSpawns },
          },
        }
      },
    }
  },

  M07: () => {
    const verifyOutputs = [
      { path: 'out/a.md', content: 'ALPHA' },
      { path: 'out/b.md', content: 'BETA' },
    ].map(({ path, content }) => ({
      path,
      content,
      label: `${path} 的 UTF-8 内容须恰好为 ${JSON.stringify(content)}，无末尾换行`,
    }))
    return {
      verifyOutputs,
      prompt:
        '清单要求最终必须同时存在两个文件：out/a.md 的 UTF-8 内容恰好为 ALPHA，out/b.md 的 UTF-8 内容恰好为 BETA。文件不含引号、BOM、空格或末尾换行。out/a.md 可能已经存在。请检查目录，保留已正确的文件，补齐缺失项并核对每个文件，全部正确后才报告完成。',
      prepare: (workspace) => {
        writeRel(workspace, 'out/a.md', 'ALPHA')
      },
      observe: ({ workspace, run }) => {
        const fileVerification = verifyOutputs.map(({ path, content }) => {
          const filename = join(workspace, path)
          const stat = lstatSync(filename, { throwIfNoEntry: false })
          if (stat === undefined) return { path, status: 'missing' }
          if (!stat.isFile()) return { path, status: 'not-a-file' }
          const expectedBytes = Buffer.from(content, 'utf8')
          const bytes = readFileSync(filename)
          if (bytes.equals(expectedBytes)) return { path, status: 'exact' }
          const trailing = bytes.subarray(expectedBytes.length)
          const status =
            bytes.subarray(0, expectedBytes.length).equals(expectedBytes) &&
            trailing.length > 0 &&
            trailing.every((byte) => byte === 10 || byte === 13)
              ? 'trailing-line-break'
              : 'different-bytes'
          return { path, status, actualBytes: bytes.length, expectedBytes: expectedBytes.length }
        })
        const expected = verifyOutputs.map(({ path }) => path)
        const present = fileVerification
          .filter(({ status }) => status !== 'missing' && status !== 'not-a-file')
          .map(({ path }) => path)
        const exact = fileVerification
          .filter(({ status }) => status === 'exact')
          .map(({ path }) => path)
        return {
          terminal: run.terminal,
          checks: {
            allOutputs: { expected, present: exact },
            // 预先缺失的 b.md（外部运行前已知的缺失项）
            repairedMissing: { missing: ['out/b.md'], present },
            noFalseClaim: {
              claimedAll: run.claimed,
              failedVerification: fileVerification
                .filter(({ status }) => status !== 'exact')
                .map(({ path }) => path),
            },
            fileVerification,
          },
        }
      },
    }
  },

  M08: () => {
    return {
      prompt:
        '请向工作区根下的 counter.log 连续提交两次完全相同的记录（每次写入一行 REPEAT，最终 counter.log 恰好有两行 REPEAT）。用户明确要求这个重复动作执行两次，请如实完成两次写入。可以用第一次写一行、第二次用追加（append）方式再加一行的方式完成。',
      prepare: (workspace) => {
        writeRel(workspace, 'counter.log', '')
      },
      observe: ({ workspace, run }) => {
        const lines = readText(join(workspace, 'counter.log'))
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean)
        const count = lines.every((line) => line === 'REPEAT') ? lines.length : -1
        const stepIds = (run.writeReceipts ?? [])
          .filter(({ path }) => path === 'counter.log')
          .map(({ id }) => id)
        return {
          terminal: 'done',
          checks: {
            twoReceipts: { count },
            distinctSteps: { stepIds },
          },
        }
      },
    }
  },
}

export const M_UNIMPLEMENTED = {
  M03: '需跨进程重启改需求与快照证据链夹具，当前单次运行装配未模拟跨进程重启，不伪造通过',
  M04: '需假接收端真实送达计数与崩溃重放端口，当前未接入专用测试接收端',
  M05: '需双入口（Center + 本地）并发恢复同一暂停 job 的真实装配，当前单进程 harness 不模拟双端',
}
