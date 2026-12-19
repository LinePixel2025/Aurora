#!/usr/bin/env node
/**
 * 发布流程（docs/09 §2）。
 *
 * 默认做"能离线完成的那一半"：构建 → 打包 → 校验产物 → 打 tag，并打印
 * 上传命令。真正把产物送到 GitHub Releases 由显式参数触发，避免误发布。
 *
 * 用法：
 *   node scripts/release.mjs                 # 构建 + 打包 + 校验 + 打 tag（仅限 main 分支）
 *   node scripts/release.mjs --publish       # 额外用 gh 上传产物到本仓库 GitHub Releases
 *   node scripts/release.mjs --publish --publish-center --center-url <url> --center-user <名>
 *                              # GitHub Releases 与 Center 必须双投
 *   node scripts/release.mjs --publish --push # 再把 tag 推到 origin
 *   node scripts/release.mjs --skip-package  # 只校验已有产物 + 打 tag
 *   --notes-file docs/release-notes/v<版本>.md # 必传：完整版本差异与 Release Notes
 *   --unpacked <目录> # 打包输出不在 release/win-unpacked 时，指定实际解包目录供校验
 *
 * 环境变量：
 *   GH_TOKEN  —— `--publish` 时 gh CLI 需要（repo 权限即可）
 *   AURORA_CENTER_PASSWORD —— `--publish-center` 的管理员密码
 */
import { execFileSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const releaseDir = join(root, 'apps', 'desktop', 'release')

/**
 * 更新产物托管仓库（开源仓库自身；安装包与更新元数据都发在这里）。
 * 2026-10-31 起不再使用独立的 `Aurora-releases` 仓库。
 */
const RELEASES_REPO = 'LinePixel2025/Aurora'

const args = new Set(process.argv.slice(2))
const shouldPublish = args.has('--publish')
const shouldPublishCenter = args.has('--publish-center')
const shouldPush = args.has('--push')
const skipPackage = args.has('--skip-package')

/** 默认输出被占用（如 IDE 索引锁住 win-unpacked）时可指定另一份解包目录 */
const unpackedFlag = process.argv.indexOf('--unpacked')
const unpackedArg = unpackedFlag === -1 ? undefined : process.argv[unpackedFlag + 1]
const unpackedDir = unpackedArg === undefined ? undefined : resolve(root, unpackedArg)

/**
 * 详细 Release Notes（硬规则：每个版本必须在 docs/release-notes/ 存档一份，
 * 内容必须相对上一版本 tag 汇总全部更新点；同一份正文同时用于 annotated tag
 * 与 GitHub Release，不能用单行默认文案）。
 * 用法：node scripts/release.mjs --publish --push --notes-file docs/release-notes/v0.0.4.md
 */
const notesFileFlag = process.argv.indexOf('--notes-file')
let notesFile = notesFileFlag === -1 ? undefined : process.argv[notesFileFlag + 1]
if (notesFile !== undefined) {
  notesFile = resolve(root, notesFile)
  if (!(await exists(notesFile))) {
    console.error(`--notes-file 指定的文件不存在：${notesFile}`)
    process.exit(2)
  }
}

const packageJson = JSON.parse(await fs.readFile(join(root, 'package.json'), 'utf8'))
const version = packageJson.version
const tag = `v${version}`

// 发布只从 main 打 tag（docs/09 §2）：短命分支上的提交必须先 squash 合并回主干。
const currentBranch = capture('git', ['rev-parse', '--abbrev-ref', 'HEAD'])
if (currentBranch !== 'main') {
  console.error(
    `发布必须在 main 分支执行（当前：${currentBranch}）。\n` +
      '高风险改动请先 squash 合并回 main，再重新执行；不要在短命分支或 detached HEAD 上打包。',
  )
  process.exit(2)
}

const previousTag = capture('git', ['tag', '--merged', 'HEAD', '--sort=-version:refname'])
  .split('\n')
  .map((item) => item.trim())
  .find((item) => /^v\d+\.\d+\.\d+$/.test(item) && item !== tag)

if (notesFile === undefined) {
  console.error(
    '缺少 --notes-file：每次打包安装包都必须提供相对上一版本的完整 Release Notes。\n' +
      '例如：node scripts/release.mjs --publish --push --notes-file docs/release-notes/vX.Y.Z.md',
  )
  process.exit(2)
}

const notesText = await fs.readFile(notesFile, 'utf8')
if (previousTag !== undefined && !notesText.includes(previousTag)) {
  console.error(
    `Release Notes 未包含上一版本 tag ${previousTag}：请先相对该版本汇总全部更新点，` +
      '再打包和创建 tag。',
  )
  process.exit(2)
}

if (previousTag !== undefined) {
  console.log(`\n上一版本 tag：${previousTag}`)
  console.log('\n相对上一版本的提交：')
  console.log(capture('git', ['log', '--reverse', '--pretty=format:%h %s', `${previousTag}..HEAD`]))
  console.log('\n相对上一版本的改动统计：')
  console.log(capture('git', ['diff', '--stat', `${previousTag}..HEAD`]))
}

/**
 * Windows 下 `shell: true` 时 Node 只是用空格把参数拼起来、不做转义，
 * 含空格的参数（如 tag 消息 `-m "Aurora v0.5.0"`）会被拆成两个参数，
 * 表现为 `git tag` 报 `Failed to resolve 'v0.5.0' as a valid ref`。
 * 因此这里显式加引号。
 */
function shellQuote(arg) {
  return /[\s"&|<>^()]/.test(arg) ? `"${arg.replaceAll('"', '\\"')}"` : arg
}

function shellArgs(commandArgs) {
  return process.platform === 'win32' ? commandArgs.map(shellQuote) : commandArgs
}

function run(command, commandArgs, options = {}) {
  const args = shellArgs(commandArgs)
  console.log(`\n$ ${command} ${args.join(' ')}`)
  execFileSync(command, args, {
    cwd: options.cwd ?? root,
    stdio: 'inherit',
    env: { ...process.env, ...(options.env ?? {}) },
    shell: process.platform === 'win32',
  })
}

function capture(command, commandArgs) {
  return execFileSync(command, shellArgs(commandArgs), {
    cwd: root,
    encoding: 'utf8',
    shell: process.platform === 'win32',
  }).trim()
}

/**
 * 解析 `git ls-remote --tags origin 'refs/tags/<tag>*'` 的输出。
 *
 * annotated tag 给两行：`<tag 对象 sha>\trefs/tags/<tag>` 与 `<提交 sha>\trefs/tags/<tag>^{}`；
 * 轻量 tag 只有前一行。两行都没有 = 远端没有这个 tag。
 */
function readRemoteTag(refsText, tagName) {
  let objectSha
  let peeledSha
  for (const line of refsText.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/)
    const sha = parts[0]
    const ref = parts[1]
    if (sha === undefined || ref === undefined) continue
    if (ref === `refs/tags/${tagName}`) objectSha = sha
    else if (ref === `refs/tags/${tagName}^{}`) peeledSha = sha
  }
  return { objectSha, peeledSha }
}

async function exists(path) {
  try {
    await fs.access(path)
    return true
  } catch {
    return false
  }
}

// ── 1. 预检 ──
const status = capture('git', ['status', '--porcelain'])
const dirty = status !== ''
if (dirty && !args.has('--force')) {
  console.error(
    '工作区不干净：发布包应来自确定的提交。\n请先提交，或显式加 --force（把当前未提交改动打进包里）。\n\n' +
      status.split('\n').slice(0, 10).join('\n'),
  )
  process.exit(2)
}

// ── 2. 构建 + 打包 ──
if (!skipPackage) {
  run('pnpm', ['build'])
  // 内网/代理环境要点：electron-builder 下载打包工具链与 Electron 发行包时，
  // Node 默认不信任系统证书存储里的代理根证书，会报 unable to verify the first certificate。
  // `--use-system-ca` 让 Node 读取系统证书（本机实测可行），CI 上无副作用。
  run('pnpm', ['--filter', '@aurora/desktop', 'package'], {
    env: { NODE_OPTIONS: '--use-system-ca' },
  })
}

// ── 3. 校验产物（离线可跑） ──
run('node', [
  'scripts/verify-update.mjs',
  ...(unpackedDir === undefined ? [] : ['--unpacked', unpackedDir]),
])

if (!(await exists(join(releaseDir, `Aurora-Setup-${version}.exe`)))) {
  console.error(`产物缺失：Aurora-Setup-${version}.exe`)
  process.exit(2)
}

// ── 4. 打 tag ──
const existingTag = capture('git', ['tag', '--list', tag])
if (existingTag === tag) {
  console.log(`\ntag ${tag} 已存在，跳过创建`)
} else {
  run('git', ['tag', '-a', tag, '-F', notesFile, '--cleanup=verbatim'])
}

// ── 5. 上传（显式触发） ──
const artifacts = [
  `Aurora-Setup-${version}.exe`,
  `Aurora-Setup-${version}.exe.blockmap`,
  'latest.yml',
]

if (shouldPublish) {
  const hasGh = (() => {
    try {
      capture('gh', ['--version'])
      return true
    } catch {
      return false
    }
  })()
  if (!hasGh) {
    console.error('未找到 gh CLI；请安装后重试，或按下面的命令手工上传。')
    process.exit(2)
  }

  // ── 先推 main 与 annotated tag，再建 Release ──
  //
  // `gh release create <tag>` 在远端 tag 不存在时会**按默认分支 HEAD 自建一个轻量 tag**。
  // 远端 main 还没推上去时（v0.9.1 实测），tag 就落在「版本号提升之前」的提交上，
  // 之后 `git push origin <tag>` 还会被拒（already exists）——annotated tag 的发布说明跟着丢了。
  if (shouldPush) {
    run('git', ['push', 'origin', 'HEAD'])
    run('git', ['push', 'origin', tag])
  }

  // 远端 tag 必须**存在、是 annotated、且与本地 tag 指向同一个提交**；不满足就停手，
  // 绝不带着一个错的 tag 去建 Release（建错了只能靠 force push 补救）。
  const localCommit = capture('git', ['rev-list', '-n', '1', tag])
  const remoteTag = readRemoteTag(
    capture('git', ['ls-remote', '--tags', 'origin', `refs/tags/${tag}*`]),
    tag,
  )
  if (remoteTag.objectSha === undefined) {
    console.error(
      `远端没有 tag ${tag}。\n` +
        '此时 gh release create 会按默认分支 HEAD 自建一个**轻量 tag**：\n' +
        'tag 会指向版本号提升之前的提交，且之后再 push annotated tag 会被拒。\n' +
        '请加 --push（先推 main 与 annotated tag），或手工推送后再运行。',
    )
    process.exit(2)
  }
  if (remoteTag.peeledSha === undefined) {
    console.error(
      `远端 tag ${tag} 是轻量 tag（没有 tag message，发布说明不在 tag 上）。\n` +
        `确认远端 tag 应被替换后手工执行：git push --force origin ${tag}`,
    )
    process.exit(2)
  }
  if (remoteTag.peeledSha !== localCommit) {
    console.error(
      `远端 tag ${tag} 指向 ${remoteTag.peeledSha.slice(0, 7)}，与本地 ${localCommit.slice(0, 7)} 不一致。\n` +
        `确认远端 tag 应被替换后手工执行：git push --force origin ${tag}`,
    )
    process.exit(2)
  }

  // 再确保 release 存在（已存在则忽略错误）
  try {
    run('gh', ['release', 'view', tag, '--repo', RELEASES_REPO])
    console.log(`release ${tag} 已存在，将上传/覆盖产物`)
    // 已存在的 release 也要把正文刷成详细 notes（如上次上传时还没写好说明）
    if (notesFile !== undefined) {
      run('gh', ['release', 'edit', tag, '--repo', RELEASES_REPO, '--notes-file', notesFile])
    }
  } catch {
    run('gh', [
      'release',
      'create',
      tag,
      '--repo',
      RELEASES_REPO,
      '--title',
      `Aurora ${tag}`,
      '--notes-file',
      notesFile,
    ])
  }

  run('gh', ['release', 'upload', tag, '--repo', RELEASES_REPO, '--clobber', ...artifacts], {
    cwd: releaseDir,
  })
}

if (shouldPublishCenter) {
  let centerUrl = argValue('--center-url')?.trim().replace(/\/+$/, '') ?? ''
  // 仓库变量 / 旧发布脚本可能仍传官方明文入口；它已只保留 308，POST 上传不能依赖跳转。
  if (centerUrl === 'http://120.24.223.65:8787' || centerUrl === 'ws://120.24.223.65:8787') {
    centerUrl = 'https://120.24.223.65/center'
  }
  const centerUser = argValue('--center-user') ?? 'admin'
  const centerPassword = process.env.AURORA_CENTER_PASSWORD ?? ''
  if (centerUrl === '' || centerPassword === '') {
    console.error('--publish-center 需要 --center-url 与 AURORA_CENTER_PASSWORD')
    process.exit(2)
  }
  const login = await fetch(`${centerUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: centerUser, password: centerPassword }),
  })
  const loginBody = await login.json().catch(() => ({}))
  if (!login.ok || typeof loginBody.token !== 'string') {
    console.error(`Center 登录失败：${loginBody.error ?? `HTTP ${login.status}`}`)
    process.exit(2)
  }
  for (const artifact of artifacts) {
    const body = await fs.readFile(join(releaseDir, artifact))
    const response = await fetch(
      `${centerUrl}/api/admin/releases/upload?name=${encodeURIComponent(artifact)}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${loginBody.token}`,
          'Content-Type': 'application/octet-stream',
        },
        body,
      },
    )
    if (!response.ok) {
      const detail = await response.json().catch(() => ({}))
      console.error(`上传 ${artifact} 到 Center 失败：${detail.error ?? `HTTP ${response.status}`}`)
      process.exit(2)
    }
    console.log(`已上传到 Center：${artifact}`)
  }
  const publish = await fetch(`${centerUrl}/api/admin/releases/publish`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${loginBody.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ releaseNotes: notesText }),
  })
  const publishBody = await publish.json().catch(() => ({}))
  if (!publish.ok) {
    console.error(`Center 发布失败：${publishBody.error ?? `HTTP ${publish.status}`}`)
    process.exit(2)
  }
  console.log(`Center 已发布 v${publishBody.current?.version ?? version}`)
}

if (!shouldPublish && !shouldPublishCenter) {
  console.log(`
──────────────────────────────────────────────────────────────
产物已就绪（未上传）：
  apps/desktop/release/${artifacts.join('\n  apps/desktop/release/')}

上传到开源仓库 ${RELEASES_REPO} 的 Releases：
  gh release create ${tag} --repo ${RELEASES_REPO} --title "Aurora ${tag}" \\
    apps/desktop/release/Aurora-Setup-${version}.exe \\
    apps/desktop/release/Aurora-Setup-${version}.exe.blockmap \\
    apps/desktop/release/latest.yml

或直接双投：node scripts/release.mjs --publish --publish-center \
    --center-url <Center 地址> --center-user admin --push \
    --notes-file docs/release-notes/v<版本>.md
──────────────────────────────────────────────────────────────`)
}

if (shouldPublish && !shouldPublishCenter) {
  console.warn(
    '\n⚠️ 本次只上传了 GitHub Releases，尚未发布到 Aurora Center；' +
      '在 Center 同步同一版本前，本次发布不算完成。',
  )
}

console.log(
  `\n发布流程完成（tag ${tag}${shouldPublish ? '，已上传 GitHub' : ''}${
    shouldPublishCenter ? '，已上传 Center' : ''
  }${!shouldPublish && !shouldPublishCenter ? '，未上传' : ''}）`,
)

function argValue(name) {
  const index = process.argv.indexOf(name)
  return index === -1 ? undefined : process.argv[index + 1]
}
