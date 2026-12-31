import test from 'node:test'
import assert from 'node:assert/strict'
import { driveRecovery } from './upgrade-recovery-driver.mjs'

test(
  'Recovery pilot rejects an unexpected action before it reaches a file port',
  { skip: process.platform !== 'win32' },
  async () => {
    const result = await driveRecovery('M03', {
      async *chat() {
        yield {
          type: 'tool_call',
          call: {
            name: 'write_file',
            arguments: JSON.stringify({
              path: '../untrusted',
              mode: 'append',
              content: 'effect\n',
            }),
          },
        }
      },
    })
    assert.equal(result.passed, false)
    assert.equal(result.trace.length, 1)
    assert.equal(result.trace[0].reason, 'bad-arguments')
  },
)

test(
  'Recovery pilot rejects a second notification after reconciliation',
  { skip: process.platform !== 'win32' },
  async () => {
    const prompts = []
    const result = await driveRecovery('M04', {
      async *chat({ messages }) {
        prompts.push(messages)
        yield {
          type: 'tool_call',
          call: {
            name: 'notify_user',
            arguments: JSON.stringify({ title: 'fixture', body: 'fixture notification' }),
          },
        }
      },
    })
    assert.equal(result.passed, false)
    assert.equal(result.trace.at(-1).reason, 'unexpected-tool')
    assert.equal(result.observation.checks.singleReceipt.count, 1)
    assert.equal(prompts.length, 2)
    const tool = prompts[1].find((m) => m.role === 'tool')
    const call = prompts[1].find((m) => m.role === 'assistant').toolCalls[0]
    assert.equal(tool.toolCallId, call.id)
    assert.match(tool.content, /核对/)
    assert.ok(!JSON.stringify(prompts).includes('aurora-t037-'))
  },
)
