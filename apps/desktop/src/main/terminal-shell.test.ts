import { describe, expect, it } from 'vitest'
import { terminalShellExecutable } from './terminal-shell.js'

describe('terminalShellExecutable', () => {
  it('Windows 上分别映射到系统 PowerShell 与 CMD', () => {
    expect(terminalShellExecutable('powershell', 'win32')).toBe('powershell.exe')
    expect(terminalShellExecutable('cmd', 'win32')).toBe('cmd.exe')
  })

  it('非 Windows 保持既有 SHELL / bash 回落，不让配置枚举冒充平台支持', () => {
    expect(terminalShellExecutable('cmd', 'linux', '/bin/zsh')).toBe('/bin/zsh')
    expect(terminalShellExecutable('powershell', 'linux', null)).toBe('/bin/bash')
  })
})
