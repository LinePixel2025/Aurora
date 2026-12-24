import type { TerminalShell } from '@aurora/shared'

/**
 * 手动终端配置到系统可执行文件的纯映射（v53）。
 *
 * Windows 产品路径只会在 PowerShell 与 CMD 之间选择；非 Windows 平台保留既有
 * `$SHELL` 回落，避免把仅面向 Windows 的用户设置扩散成平台支持承诺。
 */
export function terminalShellExecutable(
  shell: TerminalShell,
  platform: NodeJS.Platform = process.platform,
  fallbackShell: string | null = process.env.SHELL ?? null,
): string {
  if (platform === 'win32') return shell === 'cmd' ? 'cmd.exe' : 'powershell.exe'
  return fallbackShell ?? '/bin/bash'
}
