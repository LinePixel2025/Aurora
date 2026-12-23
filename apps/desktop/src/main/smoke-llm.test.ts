import { afterEach, describe, expect, it } from 'vitest'
import { backgroundPromptMarker } from '@aurora/agent-core'
import { TITLE_PROMPT_MARKER } from './session-title.js'
import { startStubLlmServer, type StubLlmServer } from './smoke-llm.js'

let server: StubLlmServer | undefined

afterEach(async () => {
  await server?.close()
  server = undefined
})

async function postMessages(
  baseUrl: string,
  messages: Array<{ role: string; content: string }>,
): Promise<Response> {
  return fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messages }),
  })
}

describe('smoke-llm 后台请求隔离', () => {
  it('统一标记自动排除出对话计数与定型快照；已知分支正常回复，未知分支显式失败', async () => {
    server = await startStubLlmServer()

    const normal = await postMessages(server.baseUrl, [{ role: 'user', content: '普通提问' }])
    expect(normal.status).toBe(200)
    await normal.text()
    expect(server.chatRequestCount()).toBe(1)
    expect(server.getRecordedRequests()).toHaveLength(1)

    const title = await postMessages(server.baseUrl, [
      { role: 'user', content: `${TITLE_PROMPT_MARKER}\n给这段对话起标题` },
    ])
    expect(title.status).toBe(200)
    await title.text()
    expect(server.titleRequestCount()).toBe(1)
    expect(server.chatRequestCount()).toBe(1)
    expect(server.getRecordedRequests()).toHaveLength(1)

    const unknown = await postMessages(server.baseUrl, [
      { role: 'user', content: backgroundPromptMarker('future-background-task') },
    ])
    expect(unknown.status).toBe(500)
    expect(await unknown.text()).toContain('未登记的后台 LLM 请求 kind')
    expect(server.chatRequestCount()).toBe(1)
    expect(server.getRecordedRequests()).toHaveLength(1)
  })
})
