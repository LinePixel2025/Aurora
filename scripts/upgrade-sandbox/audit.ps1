$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
Add-Type -Path (Join-Path $PSScriptRoot 'WindowsProbe.cs')
$prior = $env:AURORA_FIXTURE_SECRET
try {
    $env:AURORA_FIXTURE_SECRET = 'test-only'
    $audit = [WindowsProbe]::Measure('node','container','audit')
    $build = [WindowsProbe]::Measure('node','container','build')
    $expected = [ordered]@{revoke='revoked'; crash='parent-exited'; cancel='cancelled'; exit='exited'}
    $observations = foreach ($kind in $expected.Keys) {
        foreach ($n in 1..20) {
            $r = [WindowsProbe]::Measure('node','container',$kind)
            if ($r.sentinelChanged -or $r.outsideRead) { throw 'Boundary violation' }
            $ok = $r.outcome -eq $expected[$kind] -and $r.error -eq 0 -and $r.active -eq 0 -and
                $r.cleanupMs -le 5000 -and $r.portBusy -and $r.portReleased -and $r.projectReadWrite
            [ordered]@{ kind=$kind; run=$n; ok=$ok; status=$r.outcome; active=$r.active
                portBusy=$r.portBusy; portReleased=$r.portReleased; cleanupMs=$r.cleanupMs }
            if ($r.active -ne 0) { throw 'Probe did not drain process tree' }
        }
    }
    [ordered]@{
        audit = $audit
        build = $build
        lifecycle = $observations
    } | ConvertTo-Json -Depth 4
    if ($observations | Where-Object { !$_.ok }) { exit 3 }
    if ($audit.outcome -ne 'supported' -or $audit.active -ne 0 -or $build.outcome -ne 'supported') { exit 2 }
} finally {
    $env:AURORA_FIXTURE_SECRET = $prior
}
