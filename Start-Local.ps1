param(
    [string]$NodePath = 'node',
    [ValidatePattern('^auto$|^\.venv(?:-[a-z0-9-]+)?$')][string]$BackendVenv = 'auto',
    [ValidatePattern('^$|^[a-z0-9][a-z0-9-]{0,63}$')][string]$FrontendStage = 'auto',
    [switch]$SkipBuild,
    [switch]$Rebuild,
    [switch]$BuildOnly,
    [switch]$CheckOnly,
    [switch]$DatabaseOnly,
    [switch]$NoBrowser
)
$ErrorActionPreference = 'Stop'
$projectRoot = $PSScriptRoot
$backendRoot = Join-Path $projectRoot 'backend'
. (Join-Path $projectRoot 'scripts\local-runtime.ps1')
if ($DatabaseOnly) {
    if ($CheckOnly -or $BuildOnly -or $Rebuild -or $SkipBuild) {
        throw 'Use -DatabaseOnly by itself. It does not run builds, migrations or seed data.'
    }
    $stateRoot = Join-Path $backendRoot '.tmp\local-run'
    New-Item -ItemType Directory -Path $stateRoot -Force | Out-Null
    $lock = [System.IO.File]::Open((Join-Path $stateRoot 'launcher.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
    try {
        $pipe = Get-LocalDockerPipe
        $ids = @(& docker --host $pipe compose --project-directory $backendRoot ps -a -q postgres)
        if ($LASTEXITCODE -ne 0 -or $ids.Count -ne 1 -or $ids[0] -notmatch '^[0-9a-f]{64}$') {
            throw 'Expected one existing PostgreSQL container. No container was created.'
        }
        $id = $ids[0]
        $state = & docker --host $pipe inspect --format '{{.Name}}|{{.State.Status}}' $id
        if ($LASTEXITCODE -ne 0 -or $state -notmatch '^/backend-postgres-1\|(running|created|exited)$') {
            throw 'Unexpected PostgreSQL container name or state.'
        }
        if ($state -ne '/backend-postgres-1|running') {
            & docker --host $pipe start $id | Out-Null
            if ($LASTEXITCODE -ne 0) { throw 'Could not start the existing PostgreSQL container.' }
        }
        $deadline = (Get-Date).AddSeconds(30)
        do {
            & docker --host $pipe exec $id pg_isready -q -U careerproof -d careerproof
            if ($LASTEXITCODE -eq 0) {
                Write-Output 'Existing PostgreSQL ready. No application startup, migrations or seeding.'
                return
            }
            Start-Sleep -Milliseconds 500
        } while ((Get-Date) -lt $deadline)
        throw 'Timed out waiting for PostgreSQL.'
    } finally { $lock.Dispose() }
}
if ($SkipBuild -and $Rebuild) { throw 'Choose -SkipBuild or -Rebuild, not both.' }
$envPath = Join-Path $backendRoot '.env'
foreach ($target in @($envPath, (Join-Path $projectRoot 'jianli\.env.local'))) {
    if (!(Test-Path -LiteralPath $target -PathType Leaf)) {
        $template = [System.IO.Path]::Combine((Split-Path -Parent $target), '.env.example')
        try { [System.IO.File]::Copy($template, $target, $false) }
        catch [System.IO.IOException] {
            if (!(Test-Path -LiteralPath $target -PathType Leaf)) { throw }
        }
    }
}
$nodeCommand = Get-Command $NodePath -ErrorAction Stop
$nodeExecutable = $nodeCommand.Source
if (!$nodeExecutable) { throw 'NodePath must resolve to a Node executable.' }
$backendCandidates = @($BackendVenv)
if ($BackendVenv -eq 'auto') {
    $backendCandidates = @('.venv') + @(Get-ChildItem -LiteralPath $backendRoot -Directory -Filter '.venv-*' | Sort-Object Name | Select-Object -ExpandProperty Name)
}
$backendVerified = $false
$backendAttempts = @()
foreach ($candidate in $backendCandidates) {
    if ($candidate -notmatch '^\.venv(?:-[a-z0-9-]+)?$') { continue }
    $directory = Join-Path $backendRoot $candidate
    if (!(Test-Path -LiteralPath $directory)) { $backendAttempts += "$candidate -> directory missing ($directory)"; continue }
    if ((Get-Item -LiteralPath $directory).Attributes -band [System.IO.FileAttributes]::ReparsePoint) { $backendAttempts += "$candidate -> reparse point rejected ($directory)"; continue }
    $pythonCandidate = Join-Path $directory 'Scripts\python.exe'
    if (!(Test-Path -LiteralPath $pythonCandidate)) { $backendAttempts += "$candidate -> python.exe missing ($pythonCandidate)"; continue }
    Push-Location $backendRoot
    $probeErrorAction = $ErrorActionPreference
    try { $ErrorActionPreference = 'Continue'; $metadata = & $pythonCandidate -m evals.verify_dependency_environment 2>&1; $verified = $LASTEXITCODE -eq 0 }
    finally { $ErrorActionPreference = $probeErrorAction; Pop-Location }
    if ($verified) { $BackendVenv = $candidate; $backendVerified = $true; break }
    $reason = ($metadata | Where-Object { $_ } | Select-Object -First 1)
    if ($reason) { $reason = ([string]$reason).Trim().Substring(0, [Math]::Min(200, ([string]$reason).Trim().Length)) }
    $backendAttempts += "$candidate -> python $pythonCandidate -> $reason"
}
if (!$backendVerified) {
    # Name every interpreter that was tried and why it failed: no silent install or downgrade.
    throw ("No selected local Python environment matches current dependency pins. Tried:`n" + ($backendAttempts -join "`n") + "`nInstall backend dependencies or select -BackendVenv explicitly.")
}
$frontendCandidates = @($FrontendStage)
if ($FrontendStage -eq 'auto') {
    $frontendCandidates = @('') + @(Get-ChildItem -LiteralPath (Join-Path $backendRoot '.tmp') -Directory -Filter 'dep-frontend-*' -ErrorAction SilentlyContinue | Sort-Object Name | Select-Object -ExpandProperty Name)
}
$frontendVerified = $false
$frontendAttempts = @()
foreach ($candidate in $frontendCandidates) {
    $directory = if ($candidate) { Join-Path $backendRoot ".tmp\$candidate" } else { Join-Path $projectRoot 'jianli' }
    if (!(Test-Path -LiteralPath $directory) -or ((Get-Item -LiteralPath $directory).Attributes -band [System.IO.FileAttributes]::ReparsePoint)) { $frontendAttempts += "$directory -> missing or reparse point"; continue }
    $probeErrorAction = $ErrorActionPreference
    try { $ErrorActionPreference = 'Continue'; $metadata = & $nodeExecutable (Join-Path $projectRoot 'scripts\dependencies\verify-frontend-runtime.mjs') --project-root $directory --expected-root (Join-Path $projectRoot 'jianli') 2>&1; $verified = $LASTEXITCODE -eq 0 }
    finally { $ErrorActionPreference = $probeErrorAction }
    if ($verified) { $FrontendStage = $candidate; $frontendVerified = $true; break }
    # Keep the verifier's own reason (stale lock / stale next runtime / stale source) so the
    # operator sees the exact path and mismatch instead of a generic failure. Take the text
    # after "AssertionError[...]: " / "Error: " and ignore stack frames, source lines and the
    # Node version footer.
    $reason = $null
    foreach ($line in ($metadata | ForEach-Object { [string]$_ })) {
        if ($line -match '^\s*at\s' -or $line -match 'throw new Error' -or $line -match '^Node\.js v') { continue }
        if ($line -match '(?:AssertionError|Error)(?:\s*\[[^\]]*\])?:\s*(.+)$') { $reason = $Matches[1].Trim(); break }
    }
    if ($reason) { $reason = $reason.Substring(0, [Math]::Min(200, $reason.Length)) } else { $reason = 'verifier produced no reason' }
    $frontendAttempts += "$directory -> $reason"
}
if (!$frontendVerified) {
    throw ("No selected frontend matches current lock and source. Tried:`n" + ($frontendAttempts -join "`n") + "`nRun npm ci in jianli/ or select an up-to-date -FrontendStage.")
}
$frontendRoot = Join-Path $projectRoot 'jianli'
if ($FrontendStage) { $frontendRoot = Join-Path $backendRoot ".tmp\$FrontendStage" }
$venvRoot = Join-Path $backendRoot $BackendVenv
foreach ($directory in @($venvRoot, $frontendRoot)) {
    $item = Get-Item -LiteralPath $directory -ErrorAction Stop
    if (!$item.PSIsContainer -or ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {
        throw 'Startup runtime directories must be local directories, not reparse points.'
    }
}
$pythonPath = Join-Path $venvRoot 'Scripts\python.exe'
$nextPath = Join-Path $frontendRoot 'node_modules\next\dist\bin\next'
$stateRoot = Join-Path $backendRoot '.tmp\local-run'
if (!(Test-Path -LiteralPath $pythonPath)) { throw 'Backend dependencies missing. Follow backend/README.md first.' }
if (!(Test-Path -LiteralPath $nextPath)) { throw 'Frontend dependencies missing. Run npm ci in jianli/ first.' }
Write-Output "Verified runtime: backend $BackendVenv; frontend $frontendRoot"
if (!$BuildOnly) {
    $configHash = Get-LocalConfigDigest $envPath
    Assert-LocalConfiguration -PythonPath $pythonPath -BackendRoot $backendRoot
}
if ($CheckOnly) {
    Write-Output 'Runtime/source preflight passed; no services, migrations, builds or model calls started.'
    return
}
$cacheScript = Join-Path $projectRoot 'scripts\local-build-cache.mjs'
$buildStamp = Join-Path $stateRoot 'frontend-build.json'
$buildState = & $nodeExecutable $cacheScript inspect $frontendRoot $buildStamp | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw 'Could not fingerprint the production build.' }
if ($SkipBuild -and !$buildState.reusable) { throw 'No verified current production build. Run without -SkipBuild.' }
function Show-LocalReady {
    Write-Output 'CareerProof is ready at http://127.0.0.1:3001/login'
    Write-Output 'Sign in with your existing account, or register at http://127.0.0.1:3001/register.'
    if (!$NoBrowser) {
        try { Start-Process -FilePath 'http://127.0.0.1:3001/login' -ErrorAction Stop }
        catch { Write-Warning 'Open http://127.0.0.1:3001/login in your browser.' }
    }
}
New-Item -ItemType Directory -Path $stateRoot -Force | Out-Null
$statePath = Join-Path $stateRoot 'processes.json'
$launchLock = $null
$owned = @()
$savedBackendOrigin = $env:BACKEND_ORIGIN
$savedNextDistDir = $env:NEXT_DIST_DIR
try {
    try { $launchLock = [System.IO.File]::Open((Join-Path $stateRoot 'launcher.lock'), 'OpenOrCreate', 'ReadWrite', 'None') }
    catch { throw 'Another local launch/stop is in progress. Wait for it to finish.' }
    $backendDigest = Get-LocalBackendDigest $backendRoot
    $existing = Read-LocalRunManifest $statePath
    if ($null -ne $existing) {
        $live = @(Get-ValidatedLocalProcesses $existing $statePath)
        if ($live.Count) {
            if ($BuildOnly) { throw 'Stop the owned local run before rebuilding its frontend.' }
            Assert-LocalReusableManifest $existing $statePath
            if ($Rebuild -or $existing.backendVenv -ne $BackendVenv -or $existing.backendDigest -ne $backendDigest -or $existing.frontendRoot -ne $frontendRoot -or $existing.configHash -ne $configHash -or !$buildState.reusable) { throw 'Existing run differs from the selected code/runtime/config/build. Stop-Local.ps1, then start again.' }
            Wait-LocalService 'http://127.0.0.1:8000/api/v1/ready' 8000 $existing.processes[0]
            Wait-LocalService 'http://127.0.0.1:3001/login' 3001 $existing.processes[1]
            Write-Output 'Existing owned CareerProof services are healthy; reused without migration or rebuild.'
            Show-LocalReady
            return
        }
        Remove-Item -LiteralPath $statePath -Force
    }
    foreach ($port in @(3001, 8000)) {
        if (!$BuildOnly -and (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue)) { throw "Port $port belongs to another run. No process was stopped." }
    }
    if (!$BuildOnly) {
        $pipe = Get-LocalDockerPipe
        Start-LocalDockerEngine $pipe
    }
    $env:BACKEND_ORIGIN = 'http://127.0.0.1:8000'
    # next.config treats an explicit override as an isolated directory; unset
    # it to select the normal .next default and avoid inheriting E2E overrides.
    Remove-Item Env:NEXT_DIST_DIR -ErrorAction SilentlyContinue
    if ($Rebuild -or !$buildState.reusable) {
        Write-Output 'Building changed frontend (production)...'
        Push-Location $frontendRoot
        try { Invoke-LocalNative $nodeExecutable @($nextPath, 'build') }
        finally { Pop-Location }
        & $nodeExecutable $cacheScript record $frontendRoot $buildStamp | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Could not record successful production build.' }
    } else { Write-Output 'Reusing verified unchanged production build.' }
    if ($BuildOnly) { Write-Output 'Production build ready; no Docker, migrations, services, seeding or model calls started.'; return }
    if ($configHash -ne (Get-LocalConfigDigest $envPath)) { throw 'Configuration changed during startup. Run Start-Local.cmd again.' }
    Push-Location $backendRoot
    try {
        Invoke-LocalNative 'docker' @('--host', $pipe, 'compose', 'up', '-d', '--wait', 'postgres')
        Invoke-LocalNative $pythonPath @('-m', 'alembic', 'upgrade', 'head')
    } finally { Pop-Location }
    $manifest = @{ schemaVersion = 2; backendVenv = $BackendVenv; backendDigest = $backendDigest; frontendRoot = $frontendRoot; configHash = $configHash; createdAt = (Get-Date).ToUniversalTime().ToString('o'); processes = @() }
    $backendProcess = Start-Process -FilePath $pythonPath -ArgumentList '-m uvicorn app.main:app --no-proxy-headers --host 127.0.0.1 --port 8000' -WorkingDirectory $backendRoot -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $stateRoot 'backend.out.log') -RedirectStandardError (Join-Path $stateRoot 'backend.err.log')
    $owned += @{ Id = $backendProcess.Id; Started = $backendProcess.StartTime.ToUniversalTime().ToString('o'); Needle = $pythonPath; Invocation = 'uvicorn app.main:app --no-proxy-headers --host 127.0.0.1 --port 8000' }
    $manifest.processes = @($owned); Save-LocalRunManifest $statePath $manifest
    Wait-LocalService 'http://127.0.0.1:8000/api/v1/ready' 8000 $owned[0]
    $frontendProcess = Start-Process -FilePath $nodeExecutable -ArgumentList @(('"' + $nextPath + '"'), 'start', '-H', '127.0.0.1', '-p', '3001') -WorkingDirectory $frontendRoot -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $stateRoot 'frontend.out.log') -RedirectStandardError (Join-Path $stateRoot 'frontend.err.log')
    $owned += @{ Id = $frontendProcess.Id; Started = $frontendProcess.StartTime.ToUniversalTime().ToString('o'); Needle = $nextPath; Invocation = $nextPath }
    $manifest.processes = @($owned); Save-LocalRunManifest $statePath $manifest
    Wait-LocalService 'http://127.0.0.1:3001/login' 3001 $owned[1]
    Show-LocalReady
} catch {
    $originalError = $_
    if ($launchLock) { $launchLock.Dispose(); $launchLock = $null }
    if ($owned.Count -gt 0) { Invoke-LocalCleanupSafely { & (Join-Path $projectRoot 'Stop-Local.ps1') } }
    throw $originalError
} finally {
    $env:BACKEND_ORIGIN = $savedBackendOrigin
    $env:NEXT_DIST_DIR = $savedNextDistDir
    if ($launchLock) { $launchLock.Dispose() }
}
