# Optional data import into the already running site. Never starts a second site.
param([switch]$Reseed)

$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$backendRoot = Join-Path $projectRoot 'backend'
. (Join-Path $projectRoot 'scripts\local-runtime.ps1')
$envPath = Join-Path $backendRoot '.env'
$statePath = Join-Path $backendRoot '.tmp\local-run\processes.json'
$run = Read-LocalRunManifest $statePath
if (!$run) { throw 'Start the site with Start-Local.cmd before importing examples.' }
Assert-LocalReusableManifest $run $statePath
if ($run.backendVenv -notmatch '^\.venv(?:-[a-z0-9-]+)?$' -or
    $run.configHash -ne (Get-LocalConfigDigest $envPath) -or
    @(Get-ValidatedLocalProcesses $run $statePath).Count -ne 2) {
    throw 'Start the current site with its original settings before importing examples.'
}
$PythonPath = Join-Path $backendRoot "$($run.backendVenv)\Scripts\python.exe"
$RunCreatedAt = $run.createdAt
$seedMarker = Join-Path $backendRoot '.tmp\local-run\demo-ready.json'
$credentialsPath = Join-Path $backendRoot '.tmp\demo-credentials.json'
function New-RandomHex([int]$ByteCount) {
    $bytes = New-Object byte[] $ByteCount
    $generator = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try { $generator.GetBytes($bytes) } finally { $generator.Dispose() }
    return [BitConverter]::ToString($bytes).Replace('-', '').ToLowerInvariant()
}

function Ensure-DemoCredentials {
    $configured = @($env:DEMO_STUDENT_EMAIL, $env:DEMO_ENTERPRISE_EMAIL, $env:DEMO_PASSWORD)
    $provided = @($configured | Where-Object { ![string]::IsNullOrWhiteSpace($_) }).Count
    if ($provided -gt 0 -and $provided -lt 3) {
        throw 'Set DEMO_STUDENT_EMAIL, DEMO_ENTERPRISE_EMAIL and DEMO_PASSWORD together.'
    }
    if ($provided -eq 3 -or (Test-Path -LiteralPath $credentialsPath)) { return }

    $directory = Split-Path -Parent $credentialsPath
    New-Item -ItemType Directory -Path $directory -Force | Out-Null
    $suffix = New-RandomHex 6
    $credentials = @{
        studentEmail = "demo-student-$suffix@example.com"
        enterpriseEmail = "demo-enterprise-$suffix@example.com"
        password = "Cp!1$(New-RandomHex 20)"
    } | ConvertTo-Json -Compress
    [System.IO.File]::WriteAllText(
        $credentialsPath, $credentials, (New-Object System.Text.UTF8Encoding($false))
    )
    Write-Output "Local demo credentials created at $credentialsPath (not committed)."
}

function Get-DemoSeedKey {
    $database = Get-EffectiveLocalEnvValue $envPath 'DATABASE_URL'
    $accounts = if ($env:DEMO_STUDENT_EMAIL) {
        @($env:DEMO_STUDENT_EMAIL, $env:DEMO_ENTERPRISE_EMAIL, $env:DEMO_PASSWORD)
    } else { (Get-FileHash -LiteralPath $credentialsPath).Hash }
    $identity = ConvertTo-Json -InputObject (@($database) + @($accounts)) -Compress
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($identity))).Replace('-', '') }
    finally { $sha.Dispose() }
}


if ((Get-EffectiveLocalEnvValue $envPath 'APP_ENV') -cne 'development') {
    throw 'Demo accounts may only be seeded with effective APP_ENV=development.'
}
Ensure-DemoCredentials
$seedKey = Get-DemoSeedKey
$seedReady = $false
if (!$Reseed -and (Test-Path -LiteralPath $seedMarker)) {
    $savedSeed = Read-LocalRunManifest $seedMarker
    $seedReady = $savedSeed.seedKey -eq $seedKey
}
if ($seedReady) {
    Write-Output 'Existing demo initialization reused.'
} else {
    Push-Location $backendRoot
    try {
        Invoke-LocalNative $PythonPath @('-m', 'evals.seed_demo')
        Invoke-LocalNative $PythonPath @('-m', 'evals.seed_role_materials', '--apply')
    } finally {
        Pop-Location
    }
    [void][System.IO.Directory]::CreateDirectory((Split-Path -Parent $seedMarker))
    Save-LocalRunManifest $seedMarker @{ runCreatedAt = $RunCreatedAt; seedKey = $seedKey }
}
Write-Output "Demo accounts and sample materials are ready. Credentials are in $credentialsPath or the configured DEMO_* variables."
