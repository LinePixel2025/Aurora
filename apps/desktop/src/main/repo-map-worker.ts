import { readRepoMapQuery } from '@aurora/agent-core'
import { RepoMapIndex } from './tools/repo-map-index.js'
import type { RepoMapRequest, RepoMapResponse } from './tools/repo-map-port.js'

const index = new RepoMapIndex()
let queue = Promise.resolve()

process.parentPort.on('message', (message) => {
  const request = message.data as RepoMapRequest | undefined
  if (!request || !Number.isSafeInteger(request.id) || typeof request.root !== 'string') return
  queue = queue
    .then(async () => {
      const response: RepoMapResponse = { id: request.id }
      try {
        const query = readRepoMapQuery(request.query)
        if (query !== undefined)
          response.result = await index.query(request.root, query, request.textOnly)
      } catch {
        // A failed parse is retried as a bounded text query by the parent.
      }
      process.parentPort.postMessage(response)
    })
    .catch(() => undefined)
})
