import process from 'node:process'
import { createRequire } from 'node:module'
import { randomBytes, createHash } from 'node:crypto'
import { mkdtemp, copyFile, readFile, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'

const require = createRequire(import.meta.url)
const old = require(resolve(process.argv[2]))
const current = require(resolve('packages/shared/dist/index.js'))
assert.equal(old.CONFIG_VERSION, 53)
assert.equal(current.CONFIG_VERSION, 55)
const dir = await mkdtemp(join(tmpdir(), 'aurora-rollback-'))
const value = randomBytes(32).toString('hex')
const sentinel = createHash('sha256').update(value).digest('hex')
const crypto = {
  isAvailable: () => true,
  encrypt: (plain) => {
    assert.equal(plain, value)
    return sentinel
  },
  decrypt: (cipher) => {
    assert.equal(cipher, sentinel)
    return value
  },
}
const config = (folder) => join(dir, folder, 'config.json')
const secret = 'llm.providers.deepseek.apiKey'
async function use(pkg, folder, fn) {
  const store = new pkg.SettingsStore({ dir: join(dir, folder), crypto, writeDebounceMs: 0 })
  try {
    const report = await store.init()
    await fn(store, report)
    await store.flush()
  } finally {
    store.dispose()
  }
  const raw = await readFile(config(folder), 'utf8')
  assert(!raw.includes(value))
  assert.equal(JSON.parse(raw).version, pkg.CONFIG_VERSION)
  return raw
}
try {
  const original = await use(old, 'original', (s) => {
    s.update({
      llm: {
        active: 'deepseek',
        providers: {
          deepseek: {
            type: 'openai-compat',
            baseUrl: 'https://api.deepseek.com',
            apiKeyEnc: '',
            model: 'deepseek-chat',
            temperature: 0.7,
            reasoningEffort: 'auto',
          },
        },
      },
    })
    assert(s.setSecret(secret, value))
  })
  for (const fresh of [true, false]) {
    for (const enabled of [true, false]) {
      const name = 'case-' + fresh + '-' + enabled
      await mkdir(join(dir, name))
      if (!fresh) await copyFile(config('original'), config(name))
      await use(current, name, (s, r) => {
        assert.equal(r.created, fresh)
        if (!fresh) assert.equal(s.getSecret(secret), value)
        s.update({ advanced: { ...s.get().advanced, trace: { enabled } } })
      })
      await use(current, name, (s) => {
        assert.equal(s.get().advanced.trace.enabled, enabled)
        if (!fresh) assert.equal(s.getSecret(secret), value)
        s.update({ advanced: { ...s.get().advanced, trace: { enabled: false } } })
      })
      await use(current, name, (s) => assert.equal(s.get().advanced.trace.enabled, false))
      console.info('PASS', fresh ? 'fresh' : 'upgrade', 'trace', enabled)
    }
  }
  await mkdir(join(dir, 'restored'))
  await copyFile(config('original'), config('restored'))
  await use(old, 'restored', (s) => {
    assert.equal(s.getSecret(secret), value)
    assert.equal(s.get().llm.active, 'deepseek')
  })
  assert.equal(await readFile(config('original'), 'utf8'), original)
  console.info('PASS restore v53 copy, original unchanged')
} finally {
  await rm(dir, { recursive: true, force: true })
}
