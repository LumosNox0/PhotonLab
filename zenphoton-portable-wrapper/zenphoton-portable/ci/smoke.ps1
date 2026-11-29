param(
    [Parameter(Mandatory=$true)][string]$Exe,
    [Parameter(Mandatory=$true)][string]$Report
)

if (Test-Path $Report) {
    Remove-Item $Report -Force
}

$p = Start-Process -FilePath $Exe `
    -ArgumentList @('--smoke-test', "--smoke-report=$Report") `
    -PassThru

if (-not $p.WaitForExit(90000)) {
    Write-Host "SMOKE TEST TIMED OUT after 90 seconds."
    Stop-Process -Id $p.Id -Force
    throw "Electron did not exit within 90 seconds."
}

if (Test-Path $Report) {
    Get-Content $Report -Raw | Write-Host
} else {
    throw "Electron exited without creating smoke-report.json. Exit code: $($p.ExitCode)"
}

if ($p.ExitCode -ne 0) {
    throw "Smoke test failed (exit code $($p.ExitCode))"
}

Write-Host "Smoke test passed."
