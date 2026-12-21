#!/usr/bin/env node
/* global process */
/**
 * `aurora-center` 启动器：定位编译产物 `dist/cli.js` 并执行 `runCli`。
 * 全局安装（npm i -g）与工作区内直接 node 运行都适用。
 */
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const candidate = join(here, '..', 'dist', 'cli.js')

if (!existsSync(candidate)) {
  process.stderr.write('找不到 dist/cli.js —— 请先在包根目录执行构建（pnpm build）。\n')
  process.exit(1)
}

const { runCli } = await import(pathToFileURL(candidate).href)

/**
 * 退出方式：先让事件循环自然收尾，只设 `process.exitCode`。
 *
 * 直接 `process.exit(code)` 会在 undici（`fetch`）的句柄还没关完时强退，Windows 上触发
 * libuv 断言 `!(handle->flags & UV_HANDLE_CLOSING)`、退出码变成 0xC0000409 ——
 * 命令明明已经成功（结果已打印 / 发布已生效）却被判成失败（Center 0.9.5 实测）。
 *
 * 兜底：`start` 关服后若还有残留句柄，500ms 后强制退出，避免进程（或容器）挂住。
 */
runCli({ argv: process.argv.slice(2) }).then((code) => {
  process.exitCode = code
  const timer = setTimeout(() => {
    process.exit(code)
  }, 500)
  timer.unref()
})
