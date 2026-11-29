param([Parameter(Mandatory=$true)][string]$Exe, [Parameter(Mandatory=$true)][string]$Report)
if (Test-Path $Report) { Remove-Item $Report -Force }
$p = Start-Process -FilePath $Exe -ArgumentList @('--smoke-test', "--smoke-report=$Report") -Wait -PassThru
if (Test-Path $Report) { Get-Content $Report -Raw | Write-Host } else { Write-Host 'No smoke report was written.' }
if ($p.ExitCode -ne 0) { throw "Smoke test failed (exit code $($p.ExitCode))" }
Write-Host 'Smoke test passed.'
