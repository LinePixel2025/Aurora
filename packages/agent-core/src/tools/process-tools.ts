/**
 * 持久后台进程 Agent 工具定义（T06.6，docs/06「持久进程工具面与任务可见性」）。
 *
 * 纯逻辑、无 OS / Electron 依赖：只做参数校验与结果格式化；隔离 spawn、句柄归属、
 * 策略复核、逐次输入审批与密码提示拒绝全部由主进程注入的 `ProcessToolPort` 执行。
 */
import type { ToolContext, ToolDefinition, ToolResult } from './registry.js'

export const PROCESS_START_TOOL_NAME = 'process_start'
export const PROCESS_WRITE_TOOL_NAME = 'process_write'
export const PROCESS_LIST_TOOL_NAME = 'process_list'
export const PROCESS_READ_TOOL_NAME = 'process_read'
export const PROCESS_STOP_TOOL_NAME = 'process_stop'

export const PROCESS_TOOL_NAMES: readonly string[] = [
  PROCESS_START_TOOL_NAME,
  PROCESS_WRITE_TOOL_NAME,
  PROCESS_LIST_TOOL_NAME,
  PROCESS_READ_TOOL_NAME,
  PROCESS_STOP_TOOL_NAME,
]

export interface ProcessToolSummaryItem {
  handle: string
  commandSummary: string
  state: string
  readiness: string
  exitCode: number | null
  lastOutput: string
}

export interface ProcessToolPort {
  start(
    req: {
      command: string
      shell: 'powershell' | 'cmd'
      readyFile?: string
      readyTimeoutMs?: number
      pty?: boolean
    },
    ctx: ToolContext,
  ): Promise<{ outcome: string; ready: boolean; handle?: string; message: string }>
  list(ctx: ToolContext): Promise<ProcessToolSummaryItem[]>
  read(
    req: { handle: string; cursor?: number; maxBytes?: number },
    ctx: ToolContext,
  ): Promise<{
    text: string
    nextCursor: number
    lostBytes: number
    truncated: boolean
    state: string
    readiness: string
    exitCode: number | null
  }>
  write(
    req: { handle: string; text: string },
    ctx: ToolContext,
  ): Promise<{ written: boolean; bytesWritten: number; refused?: string; message: string }>
  stop(req: { handle: string }, ctx: ToolContext): Promise<{ message: string }>
}

export function createProcessTools(options: {
  port: ProcessToolPort
  shell: 'powershell' | 'cmd'
}): ToolDefinition[] {
  const { port } = options
  const guarded = (fn: (input: unknown, ctx: ToolContext) => Promise<ToolResult>) => {
    return async (input: unknown, ctx: ToolContext): Promise<ToolResult> => {
      try {
        return await fn(input, ctx)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return {
          content: `持久进程操作未执行：${message}`,
          isError: true,
          summary: '已拒绝或未执行',
        }
      }
    }
  }

  return [
    {
      name: PROCESS_START_TOOL_NAME,
      description:
        `在隔离沙箱私有工作副本中启动一个持久后台命令（默认 Shell：${options.shell}），跨工具调用保持运行。` +
        '启动成功不等于服务可用：传入 readyFile 或省略探针后通过 process_read / process_list 核对运行状态。' +
        '需要交互的程序用 process_write 逐次申请输入；不要在沙箱里跑需要密码交互的命令。写入只落在私有副本。',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: '要在隔离私有副本中运行的后台命令' },
          shell: { type: 'string', enum: ['powershell', 'cmd'], description: 'Shell 类型' },
          readyFile: {
            type: 'string',
            description: '可选：就绪标记文件相对路径；文件在本次启动后新建才判已就绪',
          },
          readyTimeoutMs: { type: 'number', description: '就绪等待毫秒数，默认 10000，上限 60000' },
          pty: { type: 'boolean', description: '是否申请 PTY（未通过隔离 PTY 矩阵时明确拒绝）' },
        },
        required: ['command'],
        additionalProperties: false,
      },
      sensitivity: 'confirm',
      timeoutMs: 70_000,
      execute: guarded(async (input, ctx) => {
        const r = rec(input)
        const command = str(r['command']).trim()
        if (!command) return { content: '缺少 command 参数', isError: true }
        const shell =
          r['shell'] === 'cmd' ? 'cmd' : r['shell'] === 'powershell' ? 'powershell' : options.shell
        const readyFile = str(r['readyFile']).trim()
        const readyTimeoutMs =
          typeof r['readyTimeoutMs'] === 'number' && Number.isFinite(r['readyTimeoutMs'])
            ? Math.min(60_000, Math.max(500, Math.round(r['readyTimeoutMs'])))
            : undefined
        const res = await port.start(
          {
            command,
            shell,
            ...(readyFile ? { readyFile } : {}),
            ...(readyTimeoutMs !== undefined ? { readyTimeoutMs } : {}),
            ...(r['pty'] === true ? { pty: true } : {}),
          },
          ctx,
        )
        return {
          content: `${res.message}\n句柄：${res.handle ?? '（无，未保留进程）'}\n启动轨迹：${res.outcome}；独立就绪：${res.ready ? '是' : '否（不等于服务可用）'}`,
          isError: res.outcome === 'ready-timeout' || res.outcome === 'exited-before-ready',
          summary: res.message.slice(0, 60),
        }
      }),
    },
    {
      name: PROCESS_LIST_TOOL_NAME,
      description: '列出当前会话名下的持久后台进程（状态与就绪状态分开、最近输出摘要与句柄）。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      sensitivity: 'safe',
      execute: guarded(async (_input, ctx) => {
        const items = await port.list(ctx)
        if (items.length === 0)
          return { content: '当前会话没有后台进程记录。', summary: '0 个后台进程' }
        const lines = items.map(
          (p) =>
            `- 句柄 ${p.handle}｜状态 ${p.state}｜就绪 ${p.readiness}｜退出码 ${p.exitCode ?? '-'}｜${p.commandSummary}｜最后输出：${p.lastOutput || '（暂无）'}`,
        )
        return { content: lines.join('\n'), summary: `${items.length} 个后台进程记录` }
      }),
    },
    {
      name: PROCESS_READ_TOOL_NAME,
      description:
        '按游标增量读取后台进程输出（单次最多 16 KiB 原始字节，缓冲上限 256 KiB）。不传 cursor 自动续读上次位置；返回的 lostBytes 表示被环形覆盖丢弃的字节数。',
      parameters: {
        type: 'object',
        properties: {
          handle: { type: 'string', description: 'process_start 返回的句柄' },
          cursor: { type: 'number', description: '绝对字节游标；省略时从上次读取位置继续' },
          maxBytes: { type: 'number', description: '本次最多读取字节数（≤16384）' },
        },
        required: ['handle'],
        additionalProperties: false,
      },
      sensitivity: 'safe',
      execute: guarded(async (input, ctx) => {
        const r = rec(input)
        const handle = str(r['handle']).trim()
        if (!handle) return { content: '缺少 handle 参数', isError: true }
        const cursor = num(r['cursor'])
        const maxBytes = num(r['maxBytes'])
        const res = await port.read(
          {
            handle,
            ...(cursor !== undefined ? { cursor } : {}),
            ...(maxBytes !== undefined ? { maxBytes } : {}),
          },
          ctx,
        )
        const header = `状态 ${res.state}｜就绪 ${res.readiness}｜退出码 ${res.exitCode ?? '-'}｜nextCursor=${res.nextCursor}｜lostBytes=${res.lostBytes}｜truncated=${res.truncated}`
        return {
          content: `${header}\n${res.text || '（本次无新输出）'}`,
          summary: `${res.state} · ${res.text.length} 字符`,
        }
      }),
    },
    {
      name: PROCESS_WRITE_TOOL_NAME,
      description:
        '向一个正在运行的隔离持久进程 stdin 写入输入（每次调用单独走用户确认，绝不因句柄已存在而免审）。默认在末尾补换行。禁止代填密码、口令或令牌；若提示输入密码或用户拒绝，会写入 0 字节并停止释放句柄。',
      parameters: {
        type: 'object',
        properties: {
          handle: { type: 'string', description: 'process_start 返回的句柄' },
          text: { type: 'string', description: '要写入的文本（单行或脚本输入，≤16 KiB）' },
          appendNewline: { type: 'boolean', description: '是否在末尾补换行，默认 true' },
        },
        required: ['handle', 'text'],
        additionalProperties: false,
      },
      sensitivity: 'confirm',
      execute: guarded(async (input, ctx) => {
        const r = rec(input)
        const handle = str(r['handle']).trim()
        const rawText = typeof r['text'] === 'string' ? r['text'] : ''
        if (!handle) return { content: '缺少 handle 参数', isError: true }
        if (!rawText) return { content: '缺少 text 参数（空输入请改用 stop）', isError: true }
        const text =
          r['appendNewline'] !== false && !rawText.endsWith('\n') ? rawText + '\n' : rawText
        const res = await port.write({ handle, text }, ctx)
        return {
          content: res.message,
          isError: !res.written,
          summary: res.written
            ? `已写入 ${res.bytesWritten} 字节`
            : `已拒绝写入（${res.refused ?? 'denied'}）`,
        }
      }),
    },
    {
      name: PROCESS_STOP_TOOL_NAME,
      description: '停止当前会话名下的一个持久后台进程整棵树并释放句柄；重复调用幂等。',
      parameters: {
        type: 'object',
        properties: { handle: { type: 'string', description: '要停止的进程句柄' } },
        required: ['handle'],
        additionalProperties: false,
      },
      sensitivity: 'safe',
      execute: guarded(async (input, ctx) => {
        const handle = str(rec(input)['handle']).trim()
        if (!handle) return { content: '缺少 handle 参数', isError: true }
        const res = await port.stop({ handle }, ctx)
        return { content: res.message, summary: '已停止后台进程' }
      }),
    },
  ]
}

function rec(input: unknown): Record<string, unknown> {
  return typeof input === 'object' && input !== null && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : {}
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}
