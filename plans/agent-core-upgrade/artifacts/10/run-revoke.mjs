import process from 'node:process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

if (process.platform !== 'win32') throw Error('Windows only')
const root = mkdtempSync(join(tmpdir(), 'aurora-revoke-'))
const require = createRequire(resolve('apps/desktop/package.json'))
const build = createRequire(require.resolve('vite'))('esbuild')
const out = resolve('apps/desktop/node_modules/.cache', root.slice(-6) + '-revoke.cjs')
try {
  build.buildSync({
    entryPoints: [fileURLToPath(new URL('./revoke-check.mjs', import.meta.url))],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    external: ['electron', '@lydell/node-pty'],
    outfile: out,
  })
  const env = { ...process.env, AURORA_REVOKE_TMP: root }
  delete env.ELECTRON_RUN_AS_NODE
  const result = spawnSync(require('electron'), [out], {
    env,
    stdio: 'inherit',
    timeout: 65000,
    windowsHide: true,
  })
  if (result.error) throw result.error
  process.exitCode = result.status ?? 2
} finally {
  rmSync(out, { force: true })
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 })
}
