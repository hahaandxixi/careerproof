<#
.SYNOPSIS
One-click candidate build, seal, selection, and optional health/smoke checks
from the source repository into a local V1 runtime linked worktree.

.DESCRIPTION
Eliminates the manual V1 release error traps:
  1. Requires -RuntimeDir explicitly and verifies the target commit exists,
     RuntimeDir is a linked git worktree of the same repository as the source
     on a different root path (not the source itself, its ordinary subdirectory,
     or a directory junction), the runtime worktree has no dirty tracked edits,
     and no build artifact or metadata with the same name already exists.
  2. Checks out the detached commit in the runtime worktree.
  3. Captures pre-build input hashes (scripts/candidate-artifact.mjs capture).
  4. Runs `next build` with NEXT_DIST_DIR and BACKEND_ORIGIN=http://127.0.0.1:8140.
  5. Automatically restores `jianli/tsconfig.json` and `jianli/next-env.d.ts`
     mutated by Next.js so `seal` never fails with "Build inputs changed".
  6. Seals the candidate artifact.
  7. Optionally stops running V1 processes (-StopRunning), selects the frontend
     build and invokes Select-V1Build.ps1 (-Select), and verifies /api/v1/ready,
     BUILD_ID on :3140, and scripts/e2e/ui-smoke.mjs (-Smoke).
#>
param(
    [string]$Commit = "",
    [string]$Tag = "release",
    [string]$RuntimeDir = "",
    [string]$BackendOrigin = "http://127.0.0.1:8140",
    [string]$FrontendOrigin = "http://127.0.0.1:3140",
    [switch]$Select,
    [switch]$StopRunning,
    [switch]$Smoke
)

$ErrorActionPreference = "Stop"

if ([string]::IsNullOrWhiteSpace($RuntimeDir)) {
    throw "-RuntimeDir is required. Specify the linked git worktree path to operate on."
}

function Invoke-PromotionGit([string]$Directory, [string[]]$Arguments) {
    $output = & git -C $Directory @Arguments
    if ($LASTEXITCODE -ne 0) { throw "Git $($Arguments[0]) failed in $Directory" }
    return ($output -join [Environment]::NewLine).Trim()
}

$sourceRoot = (Get-Item -LiteralPath (Join-Path $PSScriptRoot "..")).FullName
$runtime = Get-Item -Force -LiteralPath $RuntimeDir
if (!$runtime.PSIsContainer) { throw "RuntimeDir must be a directory" }
for ($entry = $runtime; $null -ne $entry; $entry = $entry.Parent) {
    if ($entry.Attributes.HasFlag([IO.FileAttributes]::ReparsePoint)) {
        throw "RuntimeDir must not cross a directory junction"
    }
}
$RuntimeDir = $runtime.FullName
if ($RuntimeDir -eq $sourceRoot -or
    $RuntimeDir.StartsWith("$sourceRoot\", [StringComparison]::OrdinalIgnoreCase) -or
    $sourceRoot.StartsWith("$RuntimeDir\", [StringComparison]::OrdinalIgnoreCase)) {
    throw "RuntimeDir must be separate from the source directory"
}
if (!(Test-Path -LiteralPath (Join-Path $RuntimeDir ".git") -PathType Leaf) -or
    (Invoke-PromotionGit $RuntimeDir @("rev-parse", "--show-prefix"))) {
    throw "RuntimeDir must be the root of a linked worktree"
}
$commonArgs = @("rev-parse", "--path-format=absolute", "--git-common-dir")
$sourceCommon = Invoke-PromotionGit $sourceRoot $commonArgs
$runtimeCommon = Invoke-PromotionGit $RuntimeDir $commonArgs
if (!$sourceCommon -or $sourceCommon -ne $runtimeCommon -or
    $runtimeCommon -eq (Invoke-PromotionGit $RuntimeDir @("rev-parse", "--absolute-git-dir"))) {
    throw "RuntimeDir must be a linked worktree of the source repository"
}
$dirty = Invoke-PromotionGit $RuntimeDir @("status", "--porcelain", "--untracked-files=no")
if ($dirty) { throw "Runtime worktree has uncommitted tracked modifications" }

if ([string]::IsNullOrWhiteSpace($Commit)) { $Commit = "HEAD" }
$resolvedCommit = Invoke-PromotionGit $sourceRoot @(
    "rev-parse", "--verify", "--end-of-options", "$Commit^{commit}"
)
$shortSha = $resolvedCommit.Substring(0, 7)
$safeTag = ($Tag.ToLowerInvariant() -replace "[^a-z0-9-]+", "-").Trim("-")
if ([string]::IsNullOrWhiteSpace($safeTag)) { $safeTag = "release" }
$distDir = ".next-candidate-$safeTag-$shortSha"

$candidateDir = Join-Path (Join-Path $RuntimeDir "jianli") $distDir
$buildMetaDir = Join-Path (Join-Path (Join-Path $RuntimeDir "output") "builds") $distDir
if (Test-Path -LiteralPath $candidateDir) {
    throw "Candidate build directory already exists; refusing to delete or overwrite it: $candidateDir"
}
if (Test-Path -LiteralPath $buildMetaDir) {
    throw "Build metadata directory already exists; refusing to delete or overwrite it: $buildMetaDir"
}

Write-Host "[1/6] Checking out $resolvedCommit in $RuntimeDir ..."
Invoke-PromotionGit $RuntimeDir @("checkout", "--no-overwrite-ignore", "--detach", $resolvedCommit) | Out-Null

Write-Host "[2/6] Capturing candidate input manifest ($distDir) ..."
Push-Location -LiteralPath $RuntimeDir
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
    Invoke-PromotionGit $RuntimeDir @("checkout", "--", "jianli/tsconfig.json", "jianli/next-env.d.ts") | Out-Null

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
