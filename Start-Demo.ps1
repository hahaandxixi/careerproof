param(
    [Parameter(Mandatory)][string]$PythonPath,
    [Parameter(Mandatory)][string]$RunCreatedAt,
    [switch]$Reseed
)

$ErrorActionPreference = 'Stop'
$projectRoot = $PSScriptRoot
$backendRoot = Join-Path $projectRoot 'backend'
. (Join-Path $projectRoot 'scripts\local-runtime.ps1')
$envPath = Join-Path $backendRoot '.env'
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
Write-Output 'Saved reports and local rules work without an API key. Preview reports at http://127.0.0.1:3000/demo/enterprise-scenario.'
if ((Get-LocalEnvValue $envPath 'AI_EXTERNAL_ENABLED') -ne 'true' -or
    (Get-LocalEnvValue $envPath 'AI_PROVIDER') -ne 'deepseek' -or
    [string]::IsNullOrWhiteSpace((Get-LocalEnvValue $envPath 'DEEPSEEK_API_KEY'))) {
    Write-Output 'For new AI reports on your own materials, set DEEPSEEK_API_KEY, AI_PROVIDER=deepseek and AI_EXTERNAL_ENABLED=true in backend/.env.'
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
