<#
.SYNOPSIS
One-click candidate build, seal, selection, and optional health/smoke promotion
from the source repository into the local V1 runtime worktree.

.DESCRIPTION
Eliminates the 7-step manual V1 release error traps:
  1. Verifies the target commit exists and runtime worktree has no dirty edits.
  2. Checks out the detached commit in the runtime worktree.
  3. Captures pre-build input hashes (scripts/candidate-artifact.mjs capture).
  4. Runs `next build` with NEXT_DIST_DIR and BACKEND_ORIGIN=http://127.0.0.1:8140.
  5. Automatically restores `jianli/tsconfig.json` and `jianli/next-env.d.ts`
     mutated by Next.js so `seal` never fails with "Build inputs changed".
  6. Seals the candidate artifact and invokes Select-V1Build.ps1.
  7. Optionally restarts V1 (if -Start is set) and verifies /api/v1/ready,
     BUILD_ID on :3140, and scripts/e2e/ui-smoke.mjs.
#>
param(
    [string]$Commit = "",
    [string]$Tag = "release",
    [Parameter(Mandatory = $true)][string]$RuntimeDir,
    [string]$BackendOrigin = "http://127.0.0.1:8140",
    [string]$FrontendOrigin = "http://127.0.0.1:3140",
    [switch]$Select,
    [switch]$StopRunning,
    [switch]$Smoke
)

$ErrorActionPreference = "Stop"
$sourceRoot = Resolve-Path (Join-Path $PSScriptRoot "..")

if ([string]::IsNullOrWhiteSpace($Commit)) {
    $Commit = (& git -C $sourceRoot rev-parse HEAD).Trim()
}
$resolvedCommit = (& git -C $sourceRoot rev-parse --verify "$Commit^{commit}").Trim()
if ([string]::IsNullOrWhiteSpace($resolvedCommit)) {
    throw "Unable to resolve commit '$Commit' in $sourceRoot"
}
$shortSha = $resolvedCommit.Substring(0, 7)
$safeTag = ($Tag.ToLowerInvariant() -replace "[^a-z0-9-]+", "-").Trim("-")
if ([string]::IsNullOrWhiteSpace($safeTag)) { $safeTag = "release" }
$distDir = ".next-candidate-$safeTag-$shortSha"

if (!(Test-Path -LiteralPath $RuntimeDir)) {
    throw "Runtime worktree not found: $RuntimeDir"
}

$dirty = @(& git -C $RuntimeDir status --porcelain --untracked-files=no)
if ($dirty.Count -gt 0) {
    throw "Runtime worktree has uncommitted tracked modifications:`n$($dirty -join "`n")"
}

Write-Host "[1/6] Checking out $resolvedCommit in $RuntimeDir ..."
& git -C $RuntimeDir checkout --detach $resolvedCommit | Out-Null

$candidateDir = Join-Path $RuntimeDir "jianli\$distDir"
$buildMetaDir = Join-Path $RuntimeDir "output\builds\$distDir"
if (Test-Path -LiteralPath $candidateDir) { Remove-Item -Recurse -Force -LiteralPath $candidateDir }
if (Test-Path -LiteralPath $buildMetaDir) { Remove-Item -Recurse -Force -LiteralPath $buildMetaDir }

Write-Host "[2/6] Capturing candidate input manifest ($distDir) ..."
Push-Location $RuntimeDir
try {
    & node scripts/candidate-artifact.mjs capture $distDir
    if ($LASTEXITCODE -ne 0) { throw "candidate-artifact capture failed" }

    Write-Host "[3/6] Building Next.js production bundle (BACKEND_ORIGIN=$BackendOrigin) ..."
    $prevDist = $env:NEXT_DIST_DIR
    $prevBackend = $env:BACKEND_ORIGIN
    try {
        $env:NEXT_DIST_DIR = $distDir
        $env:BACKEND_ORIGIN = $BackendOrigin
        Push-Location (Join-Path $RuntimeDir "jianli")
        try {
            & npm run build
            if ($LASTEXITCODE -ne 0) { throw "next build failed" }
        } finally {
            Pop-Location
        }
    } finally {
        $env:NEXT_DIST_DIR = $prevDist
        $env:BACKEND_ORIGIN = $prevBackend
    }

    Write-Host "[4/6] Restoring Next.js auto-mutated tsconfig.json / next-env.d.ts ..."
    & git -C $RuntimeDir checkout -- jianli/tsconfig.json jianli/next-env.d.ts

    Write-Host "[5/6] Sealing candidate artifact ..."
    & node scripts/candidate-artifact.mjs seal $distDir
    if ($LASTEXITCODE -ne 0) { throw "candidate-artifact seal failed" }

    $buildId = (Get-Content -LiteralPath (Join-Path $candidateDir "BUILD_ID") -Raw).Trim()
    Write-Host "Sealed: $distDir | BUILD_ID=$buildId | COMMIT=$resolvedCommit"

    if ($StopRunning -and (Test-Path -LiteralPath (Join-Path $RuntimeDir "Start-V1.ps1"))) {
        Write-Host "[5.5/6] Stopping existing V1 processes ..."
        & (Join-Path $RuntimeDir "Start-V1.ps1") -Stop
    }

    if ($Select) {
        Write-Host "[6/6] Selecting V1 frontend build ..."
        & powershell -ExecutionPolicy Bypass -File (Join-Path $RuntimeDir "Select-V1Build.ps1") `
            -DistDir $distDir -BuildId $buildId -SourceCommit $resolvedCommit
        if ($LASTEXITCODE -ne 0) { throw "Select-V1Build failed" }
    } else {
        Write-Host "[6/6] Skipped Select-V1Build (pass -Select to activate)."
    }

    if ($Smoke) {
        Write-Host "[Smoke] Verifying $BackendOrigin/api/v1/ready and $FrontendOrigin ..."
        $ready = Invoke-RestMethod -Uri "$BackendOrigin/api/v1/ready" -TimeoutSec 5
        if ($ready.data.status -ne "ready") { throw "Backend not ready: $($ready | ConvertTo-Json -Compress)" }
        $homeHtml = (Invoke-WebRequest -Uri "$FrontendOrigin/" -UseBasicParsing -TimeoutSec 5).Content
        if ($homeHtml -notmatch [regex]::Escape($buildId)) {
            throw "Live frontend at $FrontendOrigin does not serve expected BUILD_ID=$buildId"
        }
        & node (Join-Path $sourceRoot "scripts\e2e\ui-smoke.mjs") --origin $FrontendOrigin
        if ($LASTEXITCODE -ne 0) { throw "ui-smoke.mjs failed" }
    }

    Write-Output "PROMOTE_OK=$distDir|$buildId|$resolvedCommit"
} finally {
    Pop-Location
}
