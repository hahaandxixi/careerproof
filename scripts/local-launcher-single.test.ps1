# Windows PowerShell 5.1. Only stubs, no containers, installs, model calls or server processes.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot 'local-runtime.ps1')
$script:engineReady = $true
$script:starts = 0
$script:failStart = $false
function docker {
    if (($args -join ' ') -eq 'desktop start --timeout 90') {
        $script:starts++
        $global:LASTEXITCODE = [int]$script:failStart
    } elseif ($args[0] -eq '--host' -and $args[1] -eq 'local-stub' -and $args[2] -eq 'info') {
        $global:LASTEXITCODE = [int](!$script:engineReady)
    } else { throw 'Unexpected docker operation.' }
}
Start-LocalDockerEngine 'local-stub'
if ($script:starts -ne 0) { throw 'Healthy engine restarted.' }
$script:engineReady = $false
Start-LocalDockerEngine 'local-stub'
if ($script:starts -ne 1) { throw 'Stopped engine did not get a single start request.' }
$script:failStart = $true
$rejected = $false
try { Start-LocalDockerEngine 'local-stub' } catch { $rejected = $_.Exception.Message -like 'Open Docker Desktop*' }
if (!$rejected) { throw 'Engine start failure was ignored.' }

function Invoke-ProviderStub {
    if ($args[0] -ne '-c' -or $args[1] -notmatch 'get_ai_provider\(\)\.name') { throw 'Unexpected model command.' }
    $global:LASTEXITCODE = [int]$script:providerError
    return $script:provider
}
$script:provider = 'deepseek'
$script:providerError = $false
$normal = Show-LocalAiConfiguration 'Invoke-ProviderStub' $root 3>&1
if ("$normal" -notmatch 'DeepSeek AI configured') { throw 'Provider check failed.' }
foreach ($name in @('mock', 'synthetic-do-not-print')) {
    $script:provider = $name
    $script:providerError = $name -ne 'mock'
    $result = Show-LocalAiConfiguration 'Invoke-ProviderStub' $root 3>&1
    if ("$result" -notmatch 'AI is unavailable' -or "$result" -match 'synthetic-do-not-print') {
        throw 'Provider failed without a safe warning.'
    }
}
$path = Join-Path $root 'Start-Local.cmd'
$prior = $env:AI_EXTERNAL_ENABLED
try {
    $env:AI_EXTERNAL_ENABLED = 'false'
    $before = Get-LocalConfigDigest $path
    $env:AI_EXTERNAL_ENABLED = 'true'
    if ($before -eq (Get-LocalConfigDigest $path)) { throw 'AI configuration changed unnoticed.' }
} finally { $env:AI_EXTERNAL_ENABLED = $prior }
$entry = Get-Content -LiteralPath $path -Raw
if ($entry -notmatch 'set "PSModulePath="' -or $entry -notmatch 'Start-Local.ps1') {
    throw 'Wrapper lost its PowerShell entry.'
}
foreach ($old in @('Start-Demo.cmd','Start-Demo.ps1','Start-V1.cmd')) {
    if (Test-Path -LiteralPath (Join-Path $root $old)) { throw "Obsolete launcher remains: $old" }
}
$import = Get-Content -LiteralPath (Join-Path $root 'scripts\Initialize-Examples.ps1') -Raw
if ($import -notmatch 'Get-ValidatedLocalProcesses' -or $import -match 'Start-Process|&.*Start-Local\.ps1') {
    throw 'Example import must use the running site.'
}
Write-Output 'PASS one launcher, existing engine reuse, safe AI check and optional examples.'
