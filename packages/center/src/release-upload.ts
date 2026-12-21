import { createReadStream, promises as fs } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'

export async function uploadReleaseFile(
  server: string,
  token: string,
  dir: string,
  name: string,
): Promise<void> {
  const url = new URL(server + '/api/admin/releases/upload')
  url.searchParams.set('name', name)
  const path = join(dir, name)
  const { size } = await fs.stat(path)
  const request = url.protocol === 'https:' ? httpsRequest : httpRequest
  const controller = new AbortController()
  const deadline = setTimeout(() => controller.abort(), 2 * 60 * 60 * 1000)
  try {
    const req = request(url, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/octet-stream',
        'Content-Length': size,
      },
    })
    req.setTimeout(120_000, () => req.destroy(new Error('上传连续 120 秒无响应')))
    const receipt = new Promise<void>((resolve, reject) => {
      req.once('error', reject)
      req.once('response', (res) => {
        res.on('error', reject)
        if (res.statusCode !== 200) {
          res.resume()
          reject(new Error('HTTP ' + res.statusCode))
          return
        }
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (chunk: string) => {
          body += chunk
          if (body.length > 16384) res.destroy(new Error('上传回执过大'))
        })
        res.on('end', () => {
          try {
            const result = JSON.parse(body) as { ok?: boolean; name?: string; size?: number }
            if (result.ok !== true || result.name !== name || result.size !== size)
              throw new Error('上传回执不匹配')
            resolve()
          } catch (error) {
            reject(error)
          }
        })
      })
    })
    await Promise.all([
      receipt,
      pipeline(createReadStream(path, { highWaterMark: 64 * 1024 }), req),
    ])
  } finally {
    clearTimeout(deadline)
    controller.abort()
  }
}
