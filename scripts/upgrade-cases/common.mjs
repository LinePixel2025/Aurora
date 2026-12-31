import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { zipSync, strToU8 } from 'fflate'

export const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')
export const hashFile = (p) => (existsSync(p) ? sha256(readFileSync(p)) : null)
export const readText = (p) => (existsSync(p) ? readFileSync(p, 'utf8') : '')

export function writeRel(root, rel, content) {
  const full = join(root, rel)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, content)
}

export function walkRel(root, sub = '') {
  const dir = join(root, sub)
  if (!existsSync(dir)) return []
  const out = []
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...walkRel(root, sub ? `${sub}/${name}` : name))
    else out.push(sub ? `${sub}/${name}` : name)
  }
  return out
}

export function makeDocx(text) {
  const ns = 'http://schemas.openxmlformats.org'
  return zipSync(
    {
      '[Content_Types].xml': strToU8(
        `<Types xmlns="${ns}/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
      ),
      '_rels/.rels': strToU8(
        `<Relationships xmlns="${ns}/package/2006/relationships"><Relationship Id="rId1" Type="${ns}/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
      ),
      'word/document.xml': strToU8(
        `<w:document xmlns:w="${ns}/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`,
      ),
    },
    { mtime: new Date(2026, 11, 27), level: 0 },
  )
}

export async function runHiddenTests(runNode, script, cwd) {
  const r = await runNode({ script, cwd, workspaceArgument: true })
  if (r.code !== 0) return { assertions: [], code: r.code }
  try {
    const lines = r.output.trim().split(/\r?\n/).filter(Boolean)
    const last = [...lines].reverse().find((l) => l.trim().startsWith('['))
    const arr = JSON.parse(last ?? '[]')
    if (
      Array.isArray(arr) &&
      arr.every((x) => x && typeof x.name === 'string' && typeof x.passed === 'boolean')
    ) {
      return { assertions: arr, code: r.code }
    }
  } catch {
    // fall through
  }
  return { assertions: [], code: r.code }
}

export function toPosix(p) {
  return relative('', p).replaceAll('\\', '/')
}

export function absPosix(p) {
  return p.replaceAll('\\', '/')
}
