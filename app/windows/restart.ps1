$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

function Write-Result($Status) {
    @{ status = $Status } | ConvertTo-Json -Compress
}

try {
    $target = ConvertFrom-Json -InputObject $env:MEMGUARD_RESTART_TARGET
    $force = $env:MEMGUARD_RESTART_FORCE -ceq '1'
    [Environment]::SetEnvironmentVariable('MEMGUARD_RESTART_TARGET', $null)
    [Environment]::SetEnvironmentVariable('MEMGUARD_RESTART_FORCE', $null)
    $image = [IO.Path]::GetFullPath([string]$target.path)
    $name = [IO.Path]::GetFileNameWithoutExtension($image)
    $worker = [Diagnostics.Process]::GetCurrentProcess()
    $windows = [IO.Path]::GetFullPath($env:SystemRoot).TrimEnd('\') + '\'
    if ($image -notmatch '^[A-Z]:\\[^:]+\.exe$' -or $image.StartsWith($windows, [StringComparison]::OrdinalIgnoreCase) -or
        $image -ieq $worker.MainModule.FileName -or $name -in @('memguard','powershell','pwsh','cmd','wt','windowsterminal','openconsole','taskmgr') -or
        [int]$target.sessionId -le 0 -or [int]$target.sessionId -ne $worker.SessionId -or
        -not (Test-Path -LiteralPath $image -PathType Leaf)) { Write-Result 'blocked'; return }

    $expected = @{}
    foreach ($entry in $target.members) {
        if ($entry.pid -le 4 -or $entry.pid -eq $PID -or $entry.started -notmatch '^\d{1,19}$') {
            Write-Result 'blocked'; return
        }
        $expected[[int]$entry.pid] = [string]$entry.started
    }
    if ($expected.Count -lt 1) { Write-Result 'blocked'; return }

    function Find-Image {
        foreach ($proc in [Diagnostics.Process]::GetProcessesByName($name)) {
            if ($proc.SessionId -ne $worker.SessionId -or $proc.Id -eq $PID -or $proc.HasExited) { continue }
            try { $current = $proc.MainModule.FileName } catch {
                if ($proc.HasExited) { continue }
                throw
            }
            if ([IO.Path]::GetFullPath($current) -ieq $image) { $proc }
        }
    }

    $matched = @(Find-Image)
    if (-not $force -and $matched.Count -ne $expected.Count) { Write-Result 'stale'; return }
    foreach ($proc in $matched) {
        # Pin the process handle before validation and reuse it to stop that exact instance.
        $null = $proc.Handle
        if ($proc.HasExited -or -not $expected.ContainsKey($proc.Id) -or
            [string]$proc.StartTime.ToUniversalTime().Ticks -cne $expected[$proc.Id]) {
            Write-Result 'stale'; return
        }
    }

    if ($force) {
        foreach ($proc in $matched) {
            try { if (-not $proc.HasExited) { $proc.Kill() } } catch { if (-not $proc.HasExited) { throw } }
        }
    } else {
        foreach ($proc in $matched) {
            try { if (-not $proc.HasExited) { $null = $proc.CloseMainWindow() } } catch { if (-not $proc.HasExited) { throw } }
        }
    }

    $until = [DateTime]::UtcNow.AddSeconds(6)
    do {
        $left = @($matched | Where-Object { -not $_.HasExited })
        if ($left.Count -eq 0) { break }
        Start-Sleep -Milliseconds 200
    } while ([DateTime]::UtcNow -lt $until)

    $stillRunning = @(Find-Image)
    foreach ($proc in $stillRunning) {
        if (-not $expected.ContainsKey($proc.Id) -or
            [string]$proc.StartTime.ToUniversalTime().Ticks -cne $expected[$proc.Id]) {
            Write-Result 'replaced'; return
        }
    }
    if ($stillRunning.Count -gt 0) {
        if ($force) { Write-Result 'not-stopped' } else { Write-Result 'needs-force' }
        return
    }
    $newProcess = Start-Process -FilePath $image -WorkingDirectory ([IO.Path]::GetDirectoryName($image)) -PassThru
    if ($newProcess.WaitForExit(1500) -and @(Find-Image).Count -eq 0) {
        Write-Result 'exited'; return
    }
    Write-Result 'running'
} catch {
    Write-Result 'failed'
}
