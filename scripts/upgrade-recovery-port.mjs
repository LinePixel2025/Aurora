import { readFile, writeFile, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

export async function exchange(state) {
  const root = process.env.AURORA_TRIAL_PIPE
  if (!root) throw Error('No test pipe')
  const file = join(root, 'request')
  await writeFile(file + '.tmp', JSON.stringify(state), { flag: 'wx' })
  await rename(file + '.tmp', file)
  for (let i = 0; i < 1000; i++) {
    const value = await readFile(join(root, 'reply-' + state.turn), 'utf8').catch(() => null)
    if (value !== null) {
      const reply = JSON.parse(value)
      if (reply.error) throw Error('Model action rejected')
      return reply
    }
    await sleep(40)
  }
  throw Error('No test response')
}

export function recoveryProvider({ root, stage, revision }) {
  const calls = []
  return {
    id: 'recovery-pilot',
    calls,
    async *chat(req) {
      calls.push(req)
      const turn = stage === 'initial' ? 0 : calls.length
      const state = {
        stage,
        turn,
        revision: req.messages.some((m) => m.role === 'user' && m.content.includes(revision)),
        history: req.messages
          .filter((m) => m.role === 'assistant')
          .flatMap((m) => m.toolCalls?.map((t) => t.name) ?? []),
        results: req.messages.filter((m) => m.role === 'tool').length,
      }
      const reply = await exchange(state)
      if (reply.name) {
        const args = { ...reply.args }
        if (reply.name === 'write_file') {
          if (!['A', 'C'].includes(args.path)) throw Error('Unknown fixture path')
          args.path = join(root, 'target', args.path === 'A' ? 'effect.log' : 'C')
        }
        yield {
          type: 'tool_call',
          call: {
            id: turn === 0 ? 'call-1' : 'recovery-' + turn,
            name: reply.name,
            arguments: JSON.stringify(args),
          },
        }
        yield { type: 'done', finishReason: 'tool_calls' }
      } else {
        yield { type: 'text', delta: reply.text }
        yield { type: 'done', finishReason: 'stop' }
      }
    },
  }
}
