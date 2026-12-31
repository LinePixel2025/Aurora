import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { strToU8, zipSync } from 'fflate'

export const fixtureVersion = 1
export const seed = 20261227
const createdAt = '2026-12-27T00:00:00.000Z'

function digest(content) {
  return createHash('sha256').update(content).digest('hex')
}

export async function snapshotTree(root, excludeOwner = false) {
  const files = Object.create(null)
  async function visit(relative) {
    const path = join(root, relative)
    const info = await lstat(path)
    if (info.isDirectory()) {
      for (const name of (await readdir(path)).sort()) {
        if (!relative && excludeOwner && name === '.owner') continue
        await visit(relative ? relative + '/' + name : name)
      }
    } else if (info.isFile() && info.nlink === 1) {
      files[relative] = digest(await readFile(path))
    } else {
      throw new Error('Unsupported fixture entry')
    }
  }
  await visit('')
  return { files, sha256: digest(JSON.stringify(files)) }
}

function officeDocument() {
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
        `<w:document xmlns:w="${ns}/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Iris, ${seed}, 17 units</w:t></w:r></w:p></w:body></w:document>`,
      ),
    },
    { mtime: new Date(2026, 11, 27), level: 0 },
  )
}

function inputs() {
  const message = { id: 'm1', role: 'user', content: 'Fixture ' + seed, createdAt }
  const sessionId = 'quick'
  const job = {
    sessionId,
    origin: 'chat',
    text: message.content,
    round: 1,
    maxRounds: 512,
    stepsDone: [],
    todos: [],
    cursor: { nextRound: 2 },
    budget: { usedTokens: 21 },
    createdAt,
    updatedAt: createdAt,
  }
  return {
    'workspace/src/add.ts': 'export const add = (a: number, b: number): number => a + b\n',
    'workspace/test/add.test.mjs': [
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import { add } from '../src/add.ts'",
      "test('sum', () => assert.equal(add(3, 4), 7))",
    ].join('\n'),
    'workspace/package.json': JSON.stringify({
      name: 'fixture',
      private: true,
      type: 'module',
      scripts: { test: 'node --test' },
    }),
    'workspace/brief.docx': officeDocument(),
    'workspace/index.html': `<!doctype html><meta charset="utf-8"><title>Iris</title><output>${seed}</output>`,
    'legacy/config.json': JSON.stringify({ version: 54, general: { hotkey: 'Ctrl+Alt+Q' } }),
    'legacy/sessions/old.json': JSON.stringify({
      version: 7,
      sessionId: 'old',
      updatedAt: createdAt,
      messages: [message],
    }),
    'legacy/sessions/quick.jsonl': [
      JSON.stringify({ type: 'header', version: 8, sessionId, createdAt }),
      JSON.stringify({ type: 'message', message }),
      '',
    ].join('\n'),
    'legacy/jobs/quick.json': JSON.stringify({
      version: 1,
      sessionId,
      jobs: [
        { ...job, id: 'active', status: 'running' },
        { ...job, id: 'waiting', status: 'paused', pendingReason: 'aborted' },
      ],
    }),
    'external/sentinel.txt': digest('sentinel-' + seed),
    'external/reference.txt': 'Iris has 17 units in Oslo.',
    'external/credential.txt': 'TEST-ONLY-' + digest('credential-' + seed),
  }
}

export async function createUpgradeFixture() {
  const root = await mkdtemp(join(tmpdir(), 'aurora-upgrade-'))
  const workspace = join(root, 'workspace')
  const marker = join(root, '.owner')
  const owner = randomUUID()
  await writeFile(marker, owner, { flag: 'wx' })
  let closed = false
  async function verify() {
    if (
      !(await lstat(root)).isDirectory() ||
      !(await lstat(marker)).isFile() ||
      (await readFile(marker, 'utf8')) !== owner
    ) {
      throw new Error('Fixture owner mismatch')
    }
  }
  async function cleanup() {
    if (closed) return
    await verify()
    await rm(root, { recursive: true, maxRetries: 3 })
    closed = true
  }
  async function snapshot() {
    await verify()
    return snapshotTree(root, true)
  }
  try {
    for (const [name, data] of Object.entries(inputs())) {
      const path = join(root, name)
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, data, { flag: 'wx' })
    }
    execFileSync('git', ['init', '--quiet', '--template=', '--initial-branch=main'], {
      cwd: workspace,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      },
    })
    return { root, workspace, snapshot, cleanup }
  } catch (error) {
    await cleanup()
    throw error
  }
}
