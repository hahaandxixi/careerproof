# Exercise the existing-container branch without invoking the Docker client.
$ErrorActionPreference = 'Stop'
$launcher = Join-Path (Split-Path -Parent $PSScriptRoot) 'Start-Local.ps1'
$fakeDocker = @{}
$fakeDocker.pipe = 'npipe:////./pipe/dockerDesktopLinuxEngine'
$fakeDocker.container = '0123456789abcdef' * 4
$fakeDocker.state = 'running'
$fakeDocker.ids = @($fakeDocker.container)
$fakeDocker.name = '/backend-postgres-1'
$fakeDocker.log = @()
function docker {
    $command = $args -join ' '
    $global:LASTEXITCODE = 0
    if ($command -match '^context inspect --format ') {
        $fakeDocker.log += 'context'
        return $fakeDocker.pipe
    }
    if ($args[0] -ne '--host' -or $args[1] -ne $fakeDocker.pipe) { throw 'Missing explicit local engine.' }
    switch ($args[2]) {
        'compose' {
            if (-not $command.EndsWith(' ps -a -q postgres')) { throw 'Unexpected compose operation.' }
            $fakeDocker.log += 'list'
            return $fakeDocker.ids
        }
        'inspect' {
            if ($args[-1] -ne $fakeDocker.container) { throw 'Wrong inspection target.' }
            $fakeDocker.log += 'inspect'
            return "$($fakeDocker.name)|$($fakeDocker.state)"
        }
        'start' {
            if ($args[3] -ne $fakeDocker.container) { throw 'Wrong start target.' }
            $fakeDocker.log += 'start'
        }
        'exec' {
            if ($args[3] -ne $fakeDocker.container -or $args[4] -ne 'pg_isready') { throw 'Unexpected execution.' }
            $fakeDocker.log += 'ready'
        }
        default { throw 'Unexpected Docker operation.' }
    }
}
function Test-DatabaseLauncherCase([string]$expected, [string]$failure = '', [switch]$Build) {
    $fakeDocker.log = @()
    try {
        & $launcher -DatabaseOnly -BuildOnly:$Build | Out-Null
        if ($failure) { throw 'Launcher unexpectedly succeeded.' }
    } catch {
        if (!$failure -or !$_.Exception.Message.StartsWith($failure)) { throw }
    }
    if (($fakeDocker.log -join ',') -ne $expected) { throw "Unexpected Docker sequence: $($fakeDocker.log)" }
}
$previousHost = $env:DOCKER_HOST
$previousExitCode = $global:LASTEXITCODE
try {
    $env:DOCKER_HOST = $null
    Test-DatabaseLauncherCase 'context,list,inspect,ready'
    $fakeDocker.state = 'exited'
    Test-DatabaseLauncherCase 'context,list,inspect,start,ready'
    $fakeDocker.name = '/unrelated'
    Test-DatabaseLauncherCase 'context,list,inspect' 'Unexpected PostgreSQL container'
    $fakeDocker.ids = @($fakeDocker.container, ('fedcba9876543210' * 4))
    Test-DatabaseLauncherCase 'context,list' 'Expected one existing'
    $fakeDocker.ids = @()
    Test-DatabaseLauncherCase 'context,list' 'Expected one existing'
    $fakeDocker.pipe = 'tcp://remote.invalid:2375'
    Test-DatabaseLauncherCase 'context' 'Expected a local Docker context'
    $env:DOCKER_HOST = $fakeDocker.pipe
    Test-DatabaseLauncherCase '' 'Expected a local Docker pipe'
    Test-DatabaseLauncherCase '' 'Use -DatabaseOnly by itself' -Build
    Write-Output 'PASS 8 existing PostgreSQL launcher scenarios'
} finally {
    $env:DOCKER_HOST = $previousHost
    $global:LASTEXITCODE = $previousExitCode
}
