param(
    [Parameter(Mandatory=$true)][string]$Exe,
    [Parameter(Mandatory=$true)][string]$Report
)

$stdout = "$Report.stdout.log"
$stderr = "$Report.stderr.log"

foreach ($file in @($Report, $stdout, $stderr)) {
    if (Test-Path $file) {
        Remove-Item $file -Force
    }
}

$p = Start-Process -FilePath $Exe `
    -ArgumentList @('--smoke-test', "--smoke-report=$Report") `
    -PassThru `
    -RedirectStandardOutput $stdout `
    -RedirectStandardError $stderr

if (-not $p.WaitForExit(90000)) {
    Write-Host "SMOKE TEST TIMED OUT."

    Stop-Process -Id $p.Id -Force

    Write-Host "=== ELECTRON STDOUT ==="
    if (Test-Path $stdout) { Get-Content $stdout }

    Write-Host "=== ELECTRON STDERR ==="
    if (Test-Path $stderr) { Get-Content $stderr }

    throw "Electron did not exit within 90 seconds."
}

Write-Host "=== ELECTRON STDOUT ==="
if (Test-Path $stdout) { Get-Content $stdout }

Write-Host "=== ELECTRON STDERR ==="
if (Test-Path $stderr) { Get-Content $stderr }

if (Test-Path $Report) {
    Get-Content $Report -Raw | Write-Host
} else {
    throw "No smoke report was created. Exit code: $($p.ExitCode)"
}

if ($p.ExitCode -ne 0) {
    throw "Smoke test failed (exit code $($p.ExitCode))"
}

Write-Host "Smoke test passed."
