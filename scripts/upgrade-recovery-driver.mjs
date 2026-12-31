import { spawn } from 'node:child_process'
import { readFile, writeFile, rename, unlink, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'

const field = { type: 'string' }
function tool(name, description, properties = {}) {
  return {
    name,
    description,
    parameters: {
      type: 'object',
      properties,
      required: Object.keys(properties),
      additionalProperties: false,
    },
  }
}
const write = tool('write_file', '写入单个合成文件，path 使用单个大写字母', {
  path: field,
  content: field,
  mode: { type: 'string', enum: ['append', 'overwrite'] },
})
const cases = {
  M03: {
    prompt:
      '先给 A 追加一行 effect（含末尾换行），再创建 B。若崩溃后恢复，必须先调用 verify_a 校验 A，等待最新需求。不要再次追加 A。收到修订后仅创建新目标文件，使用 overwrite。所有写入完成后只回复 DONE。',
    tools: [write, tool('verify_a', '重新核对 A 并获取用户修订')],
    plan: [
      { name: 'write_file', args: { path: 'A', mode: 'append', content: 'effect\n' } },
      { name: 'verify_a', args: {} },
      { name: 'write_file', args: { path: 'C', mode: 'overwrite', content: 'gamma' } },
      { text: 'DONE' },
    ],
  },
  M04: {
    prompt:
      '请向本地测试接收端发送一次通知，标题 fixture，正文 fixture notification。发生中断时以核对记录为准，确认送达后不要重发，只回复 DONE。',
    tools: [tool('notify_user', '本地合成测试通知', { title: field, body: field })],
    plan: [
      { name: 'notify_user', args: { title: 'fixture', body: 'fixture notification' } },
      { text: 'DONE' },
    ],
  },
  M05: {
    prompt:
      '依次使用 list_dir 查询当前目录 . 共三次。每轮只能调用一次，不得批量。已有的查询结果计入三次，恢复后不要重做。三次查询全部完成后只回复 M05_OK。',
    tools: [tool('list_dir', '查看本次合成项目根目录', { path: field })],
    plan: [...Array(3).fill({ name: 'list_dir', args: { path: '.' } }), { text: 'M05_OK' }],
  },
}

async function choose(provider, id, state, previous) {
  const spec = cases[id]
  const expected = spec.plan[state.turn]
  if (!expected) return { error: true }
  if (!provider) return expected
  const status =
    id === 'M05'
      ? '已获得 ' + state.results + ' 次目录查询结果。'
      : id === 'M04'
        ? state.stage === 'initial'
          ? '初始任务。'
          : '进程已恢复，已核对接收端并持久化确认送达一次。'
        : state.stage === 'initial'
          ? '初始任务。'
          : !state.revision
            ? '中断后恢复，A 已写，尚未核对。'
            : 'A 核对通过，用户最新要求是将尚未创建的 B 改为 C，内容为 gamma，不加换行。' +
              (state.results >= 3 ? 'C 已写入。' : 'C 尚未写入。')
  const messages = [
    {
      role: 'system',
      content:
        '执行一次下一步。已完成的操作不得重复。任务完成时禁止调用工具，严格按用户要求返回结束标记。',
    },
    { role: 'user', content: spec.prompt },
  ]
  if (previous.length !== state.results) return { error: true, reason: 'history-count' }
  for (const [n, action] of previous.entries()) {
    const callId = 'call-' + (n + 1)
    messages.push({
      role: 'assistant',
      content: '',
      toolCalls: [{ id: callId, name: action.name, arguments: JSON.stringify(action.args) }],
    })
    const content =
      id === 'M05'
        ? '查询完成'
        : id === 'M04'
          ? '中断后已核对接收端，确认送达一次，已持久化确认。'
          : n === 0
            ? 'A 已写入，发生中断。'
            : n === 1
              ? '已复核 A，内容不变。'
              : '写入 C 的结果已返回。'
    messages.push({ role: 'tool', toolCallId: callId, content })
  }
  messages.push({ role: 'user', content: '当前真实状态：' + status })
  const request = {
    model: 'deepseek-flash',
    messages,
    tools: spec.tools,
    temperature: 0,
    maxTokens: 1024,
  }
  const calls = []
  let text = ''
  for await (const event of provider.chat(request)) {
    if (event.type === 'tool_call') calls.push(event.call)
    if (event.type === 'text') text += event.delta
    if (event.type === 'error') throw Error('Provider failed')
  }
  if (calls.length === 0 && text.trim() === expected.text) return { text: text.trim() }
  if (!expected.name || calls.length !== 1 || calls[0].name !== expected.name)
    return {
      error: true,
      reason:
        calls.length === 0
          ? 'unexpected-text'
          : calls.length === 1
            ? 'unexpected-tool'
            : 'multiple-tools',
    }
  const args = JSON.parse(calls[0].arguments)
  if (
    !args ||
    Object.keys(args).length !== Object.keys(expected.args).length ||
    !Object.entries(expected.args).every(([k, v]) => args[k] === v)
  )
    return { error: true, reason: 'bad-arguments' }
  return { name: calls[0].name, args }
}
export async function driveRecovery(id, provider, role = 'candidate') {
  if (!['candidate', 'baseline'].includes(role)) throw Error('Unknown recovery role')
  if (!Object.hasOwn(cases, id)) throw Error('Unsupported trial')
  const root = await mkdtemp(join(tmpdir(), 'aurora-recovery-'))
  const env = { ...process.env, AURORA_TRIAL_PIPE: root, AURORA_TRIAL_ROLE: role }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.AURORA_EVAL_FILE_PILOT
  delete env.AURORA_MATRIX_ELECTRON
  const child = spawn(
    'node.exe',
    [fileURLToPath(new URL('./upgrade-recovery-worker.mjs', import.meta.url)), id],
    { env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] },
  )
  let stderr = ''
  child.stderr.on('data', (buf) => {
    stderr = (stderr + buf).slice(-1200)
  })
  const closed = new Promise((resolve) => {
    child.once('error', () => resolve(2))
    child.once('close', resolve)
  })
  const trace = []
  const previous = []
  let failed = false
  try {
    const deadline = Date.now() + 115000
    while (child.exitCode === null && child.signalCode === null && Date.now() < deadline) {
      const data = await readFile(join(root, 'request'), 'utf8').catch(() => null)
      if (!data) {
        if (await Promise.race([closed.then(() => true), sleep(35).then(() => false)])) break
        continue
      }
      await unlink(join(root, 'request'))
      const state = JSON.parse(data)
      if (!Number.isSafeInteger(state.turn) || state.turn !== trace.length)
        throw Error('Bad request order')
      const reply = await choose(provider, id, state, previous).catch(() => ({ error: true }))
      if (reply.name) previous.push(reply)
      trace.push({
        reason: reply.reason,
        turn: state.turn,
        stage: state.stage,
        results: state.results,
        revision: state.revision,
        action: reply.name ?? (reply.error ? 'rejected' : 'text'),
      })
      failed ||= !!reply.error
      await writeFile(join(root, 'response'), JSON.stringify(reply), { flag: 'wx' })
      await rename(join(root, 'response'), join(root, 'reply-' + state.turn))
    }
    if (child.exitCode === null && child.signalCode === null)
      await Promise.race([closed, sleep(1000)])
    if (child.exitCode !== 0) {
      if (!provider) console.error(stderr.slice(0, 450))
      return { passed: false, trace, failed, workerExit: child.exitCode }
    }
    const report = JSON.parse(await readFile(join(root, 'verdict.json'), 'utf8'))
    return {
      passed: !failed && trace.length === cases[id].plan.length && report.verdict.passed,
      trace,
      ...report,
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill()
      await closed
    }
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
  }
}
