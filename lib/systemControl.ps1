param(
    [ValidateSet('play', 'pause', 'toggle', 'next', 'previous', 'seek')][string]$Action = 'toggle',
    [long]$PositionMs = 0,
    [string]$Player = ''
)

# Control-only fallback for PlayerCap players that expose no write-capable hook
# (QQ Music, Apple Music, WeSing, Kuwo). Lyrics/tracks/clocks never come from
# here: PlayerCap's hook remains the only read source. Windows PowerShell 5.1
# is required for the WinRT projection of SystemMediaTransportControls.

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Runtime.WindowsRuntime

$managerType = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]
$asTaskMethod = [System.WindowsRuntimeSystemExtensions].GetMethods() |
    Where-Object {
        $_.Name -eq 'AsTask' -and
        $_.IsGenericMethodDefinition -and
        $_.GetGenericArguments().Count -eq 1 -and
        $_.GetParameters().Count -eq 1
    } |
    Select-Object -First 1

function Wait-WinRtOperation {
    param(
        [Parameter(Mandatory = $true)]$Operation,
        [Parameter(Mandatory = $true)][Type]$ResultType
    )
    $task = $script:asTaskMethod.MakeGenericMethod($ResultType).Invoke($null, @($Operation))
    return $task.GetAwaiter().GetResult()
}

function Write-Result {
    param([hashtable]$Result)
    [Console]::Out.WriteLine(($Result | ConvertTo-Json -Compress))
    [Console]::Out.Flush()
}

try {
    $manager = Wait-WinRtOperation -Operation $managerType::RequestAsync() -ResultType $managerType
    $allSessions = @($manager.GetSessions()) | Where-Object {
        $source = [string]$_.SourceAppUserModelId
        $source -ne 'top.izuna.foliamajor' -and $source -notmatch '^(?i:folia)(\.exe)?$'
    }
    if ($allSessions.Count -eq 0) {
        Write-Result @{ ok = $false; reason = 'no-session' }
        exit 0
    }

    $patterns = @{
        'qqmusic'       = '(?i)(qqmusic|tencent.*music)'
        'applemusic'    = '(?i)(applemusic|apple.*music|appleinc)'
        'wesing'        = '(?i)(wesing|we sing)'
        'kuwo'          = '(?i)(kuwo|kwmusic)'
        'cloudmusicv3'  = '(?i)(cloudmusic|netease)'
    }
    $key = $Player.Trim().ToLowerInvariant()
    $sessions = @($allSessions)
    if ($key.Length -gt 0 -and $patterns.ContainsKey($key)) {
        $pattern = $patterns[$key]
        $sessions = @($allSessions | Where-Object { ([string]$_.SourceAppUserModelId) -match $pattern })
        if ($sessions.Count -eq 0) {
            Write-Result @{ ok = $false; reason = 'no-session'; source = '' }
            exit 0
        }
    }
    $playing = @($sessions | Where-Object {
        try { [string]$_.GetPlaybackInfo().PlaybackStatus -eq 'Playing' } catch { $false }
    })
    $session = if ($playing.Count -gt 0) { $playing[0] } else { $sessions[0] }

    $ok = $false
    if ($Action -eq 'seek') {
        if ($PositionMs -lt 0) { $PositionMs = 0 }
        $ticks = [long]$PositionMs * 10000
        try {
            $ok = Wait-WinRtOperation -Operation $session.TryChangePlaybackPositionAsync($ticks) -ResultType ([bool])
        } catch {
            Write-Result @{ ok = $false; reason = 'seek-not-supported'; source = [string]$session.SourceAppUserModelId; message = $_.Exception.Message }
            exit 0
        }
        if (-not $ok) {
            Write-Result @{ ok = $false; reason = 'seek-not-supported'; source = [string]$session.SourceAppUserModelId }
            exit 0
        }
    } else {
        try {
            switch ($Action) {
                'play'     { $ok = Wait-WinRtOperation -Operation $session.TryPlayAsync() -ResultType ([bool]) }
                'pause'    { $ok = Wait-WinRtOperation -Operation $session.TryPauseAsync() -ResultType ([bool]) }
                'toggle'   { $ok = Wait-WinRtOperation -Operation $session.TryTogglePlayPauseAsync() -ResultType ([bool]) }
                'next'     { $ok = Wait-WinRtOperation -Operation $session.TrySkipNextAsync() -ResultType ([bool]) }
                'previous' { $ok = Wait-WinRtOperation -Operation $session.TrySkipPreviousAsync() -ResultType ([bool]) }
            }
        } catch {
            Write-Result @{ ok = $false; reason = 'not-supported'; source = [string]$session.SourceAppUserModelId; message = $_.Exception.Message }
            exit 0
        }
        if (-not $ok) {
            Write-Result @{ ok = $false; reason = 'not-supported'; source = [string]$session.SourceAppUserModelId }
            exit 0
        }
    }

    Write-Result @{ ok = [bool]$ok; action = $Action; positionMs = $PositionMs; source = [string]$session.SourceAppUserModelId }
} catch {
    Write-Result @{ ok = $false; reason = 'error'; message = $_.Exception.Message }
}
