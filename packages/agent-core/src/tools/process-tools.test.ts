import { describe, expect, it, vi } from 'vitest'
import {
  PROCESS_LIST_TOOL_NAME,
  PROCESS_READ_TOOL_NAME,
  PROCESS_START_TOOL_NAME,
  PROCESS_STOP_TOOL_NAME,
  PROCESS_TOOL_NAMES,
  PROCESS_WRITE_TOOL_NAME,
  createProcessTools,
  type ProcessToolPort,
} from './process-tools.js'

function fixture() {
  const port: ProcessToolPort = {
    start: vi.fn(async () => ({
      outcome: 'ready',
      ready: true,
      handle: 'h-1',
      message: '已启动并确认就绪',
    })),
    list: vi.fn(async () => [
      {
        handle: 'h-1',
        commandSummary: 'node server.js',
        state: 'running',
        readiness: 'ready',
        exitCode: null,
        lastOutput: 'listening',
      },
    ]),
    read: vi.fn(async () => ({
      text: 'hello 中文',
      nextCursor: 12,
      lostBytes: 0,
      truncated: false,
      state: 'running',
      readiness: 'ready',
      exitCode: null,
    })),
    write: vi.fn(async (req) => ({
      written: true,
      bytesWritten: Buffer.byteLength(req.text, 'utf8'),
      message: '已写入',
    })),
    stop: vi.fn(async () => ({ message: '已停止' })),
  }
  const tools = createProcessTools({ port, shell: 'powershell' })
  const byName = new Map(tools.map((t) => [t.name, t]))
  return { port, tools, byName }
}

describe('createProcessTools（T06.6 工具定义与参数校验）', () => {
  it('导出五个工具：start/write 为 confirm，list/read/stop 为 safe', () => {
    const { tools } = fixture()
    expect(tools.map((t) => t.name).sort()).toEqual([...PROCESS_TOOL_NAMES].sort())
    expect(tools.find((t) => t.name === PROCESS_START_TOOL_NAME)?.sensitivity).toBe('confirm')
    expect(tools.find((t) => t.name === PROCESS_WRITE_TOOL_NAME)?.sensitivity).toBe('confirm')
    for (const name of [PROCESS_LIST_TOOL_NAME, PROCESS_READ_TOOL_NAME, PROCESS_STOP_TOOL_NAME]) {
      expect(tools.find((t) => t.name === name)?.sensitivity).toBe('safe')
    }
  })

  it('空 command / 空 handle 不进入端口且返回错误；start 透传 shell 与就绪文件、钳制超时', async () => {
    const { port, byName } = fixture()
    const ctx = { sessionId: 's-1' }
    const emptyStart = await byName.get(PROCESS_START_TOOL_NAME)!.execute({ command: '  ' }, ctx)
    expect(emptyStart.isError).toBe(true)
    expect(port.start).not.toHaveBeenCalled()
    const emptyRead = await byName.get(PROCESS_READ_TOOL_NAME)!.execute({ handle: '' }, ctx)
    expect(emptyRead.isError).toBe(true)
    expect(port.read).not.toHaveBeenCalled()

    const started = await byName.get(PROCESS_START_TOOL_NAME)!.execute(
      {
        command: 'node server.js',
        shell: 'cmd',
        readyFile: 'ready.flag',
        readyTimeoutMs: 999_999,
      },
      ctx,
    )
    expect(started.isError).toBe(false)
    expect(started.content).toContain('h-1')
    expect(port.start).toHaveBeenCalledWith(
      {
        command: 'node server.js',
        shell: 'cmd',
        readyFile: 'ready.flag',
        readyTimeoutMs: 60_000,
      },
      ctx,
    )
  })

  it('process_write 默认补换行、appendNewline=false 原样写入；未写入返回错误摘要', async () => {
    const { port, byName } = fixture()
    const ctx = { sessionId: 's-1' }
    const write = byName.get(PROCESS_WRITE_TOOL_NAME)!
    await write.execute({ handle: 'h-1', text: 'hello' }, ctx)
    expect(port.write).toHaveBeenCalledWith({ handle: 'h-1', text: 'hello\n' }, ctx)
    await write.execute({ handle: 'h-1', text: 'raw', appendNewline: false }, ctx)
    expect(port.write).toHaveBeenCalledWith({ handle: 'h-1', text: 'raw' }, ctx)

    vi.mocked(port.write).mockResolvedValueOnce({
      written: false,
      bytesWritten: 0,
      refused: 'password-prompt',
      message: '已拒绝',
    })
    const denied = await write.execute({ handle: 'h-1', text: 'secret' }, ctx)
    expect(denied.isError).toBe(true)
    expect(denied.summary).toContain('password-prompt')
  })

  it('端口抛错（撤权 / 不可用 / 非法游标）折成工具错误，不把异常抛给循环', async () => {
    const { port, byName } = fixture()
    vi.mocked(port.read).mockRejectedValueOnce(new Error('E_PROCESS_CURSOR'))
    const res = await byName
      .get(PROCESS_READ_TOOL_NAME)!
      .execute({ handle: 'h-1', cursor: -1 }, { sessionId: 's-1' })
    expect(res.isError).toBe(true)
    expect(res.content).toContain('E_PROCESS_CURSOR')
  })

  it('process_list 区分状态与就绪状态；process_read 展示游标与丢失字节', async () => {
    const { byName } = fixture()
    const list = await byName.get(PROCESS_LIST_TOOL_NAME)!.execute({}, { sessionId: 's-1' })
    expect(list.content).toContain('状态 running')
    expect(list.content).toContain('就绪 ready')
    const read = await byName
      .get(PROCESS_READ_TOOL_NAME)!
      .execute({ handle: 'h-1' }, { sessionId: 's-1' })
    expect(read.content).toContain('nextCursor=12')
    expect(read.content).toContain('lostBytes=0')
    expect(read.content).toContain('hello 中文')
  })
})
