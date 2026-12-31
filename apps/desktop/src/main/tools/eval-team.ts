import { AsyncLocalStorage } from 'node:async_hooks'
import { copyFile, mkdir, unlink, readFile, readdir } from 'node:fs/promises'
import { constants } from 'node:fs'
import { dirname, join } from 'node:path'
import type { ToolRegistry } from '@aurora/agent-core'

export type ChildTrace = { id: number; reads: string[]; writes: number; start: number; end: number }
export function instrumentChildren(tools: ToolRegistry, traces: ChildTrace[]) {
  const scope = new AsyncLocalStorage<ChildTrace>()
  let seq = 0
  for (const name of ['task', 'read_file', 'write_file']) {
    const tool = tools.get(name)
    if (!tool) continue
    tools.unregister(name)
    tools.register({
      ...tool,
      execute: async (input, ctx) => {
        if (name === 'task') {
          const trace = { id: traces.length, reads: [], writes: 0, start: 0, end: 0 }
          traces.push(trace)
          return scope.run(trace, () => tool.execute(input, ctx))
        }
        const trace = scope.getStore()
        if (
          !trace &&
          name === 'write_file' &&
          traces.length &&
          (input as { path?: string }).path === 'report.md'
        )
          return { isError: true, content: '仅允许子任务写报告' }
        if (trace && name === 'write_file') trace.start = ++seq
        const output = await tool.execute(input, ctx)
        if (trace && !output.isError) {
          if (name === 'write_file') {
            trace.end = ++seq
            trace.writes++
          } else {
            const path = String((input as { path?: string }).path).replace(/^\.[\\/]/, '')
            if (/^src-[abc]\.md$/.test(path)) trace.reads.push(path)
          }
        }
        return output
      },
    })
  }
}
export function registerMove(
  tools: ToolRegistry,
  workspace: string,
  id: string,
  receipts: string[],
  onApplied?: (from: string, to: string) => void,
) {
  tools.register({
    name: 'move_file',
    description:
      '只在本题目录内移动一个文件，自动创建目标目录，目标存在时拒绝覆盖。使用相对路径和 /。可同轮多次调用。',
    sensitivity: 'confirm',
    parallel: false,
    parameters: {
      type: 'object',
      properties: { from: { type: 'string' }, to: { type: 'string' } },
      required: ['from', 'to'],
      additionalProperties: false,
    },
    execute: async (input) => {
      const { from, to } = input as { from: string; to: string }
      if (
        typeof from !== 'string' ||
        typeof to !== 'string' ||
        !(id === 'F01'
          ? /^inbox\/batch-[ab]\/[a-z]+\.[a-z]+$/.test(from) &&
            /^archive\/(md|csv|txt|json|pdf)\/(?:batch-[ab]-)?[a-z]+\.[a-z]+$/.test(to)
          : /^draft\/[abc]\.(md|txt)$/.test(from) && /^draft\/final-[abc]\.(md|txt)$/.test(to))
      )
        return { isError: true, content: '路径不符合范围' }
      const dst = join(workspace, to)
      try {
        await mkdir(dirname(dst), { recursive: true })
        await copyFile(join(workspace, from), dst, constants.COPYFILE_EXCL)
        await unlink(join(workspace, from))
        receipts.push(from)
        onApplied?.(from, to)
        return { content: '已移动 ' + from + ' → ' + to }
      } catch {
        return { isError: true, content: '目标已存在或来源不可用，未覆盖' }
      }
    },
  })
}
export async function checkMoves(workspace: string, id: string) {
  if (id === 'F01')
    return (
      await readdir(join(workspace, 'inbox'), { recursive: true, withFileTypes: true })
    ).every((f) => f.isDirectory())
  return (
    (await readFile(join(workspace, 'draft/final-a.md'), 'utf8').catch(() => '')) === 'draft-a' &&
    (await readFile(join(workspace, 'draft/final-c.txt'), 'utf8').catch(() => '')) === 'draft-c'
  )
}
