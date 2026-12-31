# Offline only. Never accept an executable or command string from callers.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if (-not $IsWindows -or [Runtime.InteropServices.RuntimeInformation]::ProcessArchitecture -ne 'X64') {
  throw 'Unsupported platform, execution denied'
}
Add-Type -Path (Join-Path $PSScriptRoot 'WindowsProbe.cs')
$checks = foreach ($fault in 'init', 'missing') {
  foreach ($i in 1..10) {
    $r = [WindowsProbe]::Measure('cmd', 'restricted', $fault)
    if ($r.started -or $r.processes -ne 0 -or $r.active -ne 0 -or $r.outcome -ne $fault) {
      throw 'Failure did not deny execution'
    }
    $r
  }
}
$samples = foreach ($mode in 'restricted', 'container') {
  foreach ($shell in 'cmd', 'powershell', 'node') {
    $r = [WindowsProbe]::Measure($shell, $mode, 'none')
    if ($r.active -ne 0) { throw 'Probe failed to drain process tree' }
    $r
  }
}
# 明确支持表：正反例都通过的组合才记 supported；其余如实标 unsupported 或 unavailable。
$support = foreach ($mode in 'restricted', 'container') {
  foreach ($shell in 'cmd', 'powershell', 'node') {
    $r = $samples | Where-Object { $_.mode -eq $mode -and $_.shell -eq $shell } | Select-Object -First 1
    [ordered]@{
      shell = $shell
      mode = $mode
      outcome = $r.outcome
      supported = ($r.outcome -eq 'supported')
    }
  }
}
[ordered]@{
  os = [Environment]::OSVersion.Version.ToString()
  architecture = 'x64'
  host = $PSVersionTable.PSVersion.ToString()
  productionEnabled = $false
  fallback = $false
  support = $support
  verdict = if (@($support | Where-Object { $_.supported }).Count -eq @($support).Count) { 'all-supported' } elseif (@($support | Where-Object { $_.supported }).Count -gt 0) { 'partial' } else { 'unsupported' }
  faults = $checks
  observations = $samples
  extendedProbe = 'scripts/upgrade-sandbox/audit.ps1'
  pending = @('Windows 10', 'production driver', 'installed environment')
} | ConvertTo-Json -Depth 5
