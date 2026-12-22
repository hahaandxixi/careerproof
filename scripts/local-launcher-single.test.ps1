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
$normal = Assert-LocalConfiguration 'Invoke-ProviderStub' $root 3>&1
if ("$normal" -notmatch 'DeepSeek AI configured') { throw 'Provider check failed.' }
foreach ($name in @('mock', 'synthetic-do-not-print', 'test-runtime')) {
    $script:provider = $name
    $script:providerError = $name -eq 'synthetic-do-not-print'
    $failure = ''
    try { Assert-LocalConfiguration 'Invoke-ProviderStub' $root }
    catch { $failure = $_.Exception.Message }
    $expected = if ($name -eq 'test-runtime') { 'Refusing test data' } else { 'DeepSeek is required' }
    if ($failure -notmatch $expected -or $failure -match 'synthetic-do-not-print') {
        throw 'Unsafe settings did not abort startup with a safe diagnostic.'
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
$site = Get-Content -LiteralPath (Join-Path $root 'Start-Local.ps1') -Raw
$automated = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'Start-E2E.ps1') -Raw
if ($site -notmatch 'uvicorn app\.main:app .*--port 8000' -or
    $site -notmatch "'-p', '3001'" -or $site -match 'evals\.e2e_verification') {
    throw 'The normal launcher must always use the product application and ports.'
}
if ($automated -notmatch '\$frontendPort = 3101\b' -or $automated -notmatch '\$backendPort = 8001\b' -or
    $automated -notmatch '\$env:AI_PROVIDER = ''mock''' -or $automated -notmatch '\$env:AI_EXTERNAL_ENABLED = ''false''') {
    throw 'Automation lost its dedicated ports or no-external-AI settings.'
}
foreach ($name in @('student-browser-runner','enterprise-browser-runner','private-answer-page-runner')) {
    $runner = Get-Content -LiteralPath (Join-Path $PSScriptRoot "e2e\$name.mjs") -Encoding UTF8 -Raw
    if ($runner -notmatch 'const FRONTEND = "http://127\.0\.0\.1:3101"' -or $runner -match '127\.0\.0\.1:3001\b') {
        throw "$name must only target the dedicated automation frontend."
    }
}
foreach ($old in @('Start-Demo.cmd','Start-Demo.ps1','Start-V1.cmd')) {
    if (Test-Path -LiteralPath (Join-Path $root $old)) { throw "Obsolete launcher remains: $old" }
}
$import = Get-Content -LiteralPath (Join-Path $root 'scripts\Initialize-Examples.ps1') -Raw
if ($import -notmatch 'Get-ValidatedLocalProcesses' -or $import -match 'Start-Process|&.*Start-Local\.ps1') {
    throw 'Example import must use the running site.'
}
Write-Output 'PASS one launcher, existing engine reuse, safe AI check and optional examples.'
