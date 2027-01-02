#requires -Version 7.6
using namespace System.Management.Automation.Language

[CmdletBinding()]
param([string]$AgentDirectory = (Join-Path $HOME '.pi/agent'))

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$directory = Join-Path $AgentDirectory 'restore-pi-sessions'
if (-not (Test-Path -LiteralPath $directory -PathType Container)) { return }
$files = @(Get-ChildItem -LiteralPath $directory -File -Filter '*.json' | Sort-Object LastWriteTimeUtc -Descending)
if (!$files.Count) { return }

# Require a clean boot immediately preceded by a shutdown request. Never
# search further back if the last boot was unexpected or evidence is missing.
if ($IsLinux) {
    $boots = @(journalctl --quiet --no-pager --list-boots -n 2 -o json | ConvertFrom-Json)
    if ($LASTEXITCODE -ne 0 -or $boots.Count -ne 2 -or $boots[0].index -ne -1 -or $boots[1].index -ne 0) { return }

    # SD_MESSAGE_SHUTDOWN from logind must precede SD_MESSAGE_JOURNAL_STOP.
    # The journal can also stop during startup or a service restart.
    $request = '98268866d1d54a499c4e98921d93bc40'
    $stopped = 'd93fb3c9c24d451a97cea615ce59c00b'
    $events = @(journalctl --quiet --no-pager --boot=$($boots[0].boot_id) -n 2 -o json --output-fields=MESSAGE_ID `
        _UID=0 MESSAGE_ID=$request MESSAGE_ID=$stopped | ForEach-Object { $_ | ConvertFrom-Json })
    if ($LASTEXITCODE -ne 0 -or $events.Count -ne 2 -or $events[0].MESSAGE_ID -ne $request -or
        $events[1].MESSAGE_ID -ne $stopped) { return }

    $boot = [DateTime]::UnixEpoch.AddTicks($boots[1].first_entry * 10)
    $shutdown = [DateTime]::UnixEpoch.AddTicks([long]$events[0].__REALTIME_TIMESTAMP * 10)
    $comparer = [StringComparer]::Ordinal
} else {
    $query = "*[System[(Provider[@Name='Microsoft-Windows-Kernel-Boot'] and EventID=20) or (Provider[@Name='User32'] and EventID=1074)]]"
    try {
        $events = @(Get-WinEvent -LogName System -FilterXPath $query -MaxEvents 2)
    } catch {
        if ($_.FullyQualifiedErrorId -like 'NoMatchingEventsFound*') { return }
        throw
    }
    if ($events.Count -ne 2 -or $events[0].Id -ne 20 -or $events[1].Id -ne 1074 -or
        -not $events[0].Properties[0].Value) { return } # LastShutdownGood

    $boot = $events[0].TimeCreated.ToUniversalTime()
    $shutdown = $events[1].TimeCreated.ToUniversalTime()
    $comparer = [StringComparer]::OrdinalIgnoreCase
}
$shutdownMs = ([DateTimeOffset]$shutdown).ToUnixTimeMilliseconds()
$seen = [Collections.Generic.HashSet[string]]::new($comparer)
$sessions = [Collections.Generic.List[object]]::new()
foreach ($file in $files) {
    $current = $file.LastWriteTimeUtc -ge $boot
    try {
        $record = Get-Content -LiteralPath $file.FullName -Raw -Encoding utf8 | ConvertFrom-Json -DateKind String
        if ($record.path -isnot [string] -or -not [IO.Path]::IsPathFullyQualified($record.path) -or
            $record.id -isnot [string] -or $record.since -isnot [long]) {
            throw 'Invalid Pi activity record.'
        }
    } catch {
        Write-Warning "Skipping '$($file.FullName)': $_"
        continue
    }
    if ($current) {
        # Already opened by hand or restored at an earlier logon.
        [void]$seen.Add($record.path)
        continue
    }

    # A clean close has an exact timestamp. Otherwise allow three missed
    # five-second heartbeats when the process terminates abruptly.
    # Node writes millisecond dates through floating-point Unix seconds.
    $untilMs = [Math]::Round(($file.LastWriteTimeUtc - [DateTime]::UnixEpoch).TotalMilliseconds)
    if ($file.Name -notlike '*.closed.json') { $untilMs += 15000 }
    if ($record.since -gt $shutdownMs -or $untilMs -lt $shutdownMs -or
        -not (Test-Path -LiteralPath $record.path -PathType Leaf) -or -not $seen.Add($record.path)) {
        Remove-Item -LiteralPath $file.FullName
        continue
    }
    try {
        $header = Get-Content -LiteralPath $record.path -TotalCount 1 -Encoding utf8 | ConvertFrom-Json -DateKind String
        if ($header.type -cne 'session' -or $header.id -isnot [string] -or $header.id -cne $record.id -or
            $header.cwd -isnot [string] -or -not [IO.Path]::IsPathFullyQualified($header.cwd)) {
            throw 'Expected a matching session header with an absolute working directory.'
        }
    } catch {
        throw "Cannot read Pi session '$($record.path)': $_"
    }
    if (-not (Test-Path -LiteralPath $header.cwd -PathType Container)) {
        Write-Output "Skipping missing working directory: $($header.cwd)"
        Remove-Item -LiteralPath $file.FullName
        continue
    }
    $sessions.Add([pscustomobject]@{ Path = $record.path; Cwd = $header.cwd; Record = $file.FullName })
}
if ($sessions.Count -eq 0) {
    Write-Output 'No resumable Pi sessions.'
    return
}

$mise = (Get-Command mise -CommandType Application -ErrorAction Stop).Source
$tool = if ($IsLinux) { 'pi' } else { 'pwsh' }
$executable = & $mise which $tool
if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $executable -PathType Leaf)) {
    throw "Could not resolve mise-managed $tool."
}
foreach ($session in $sessions) {
    Write-Output "Resuming $($session.Path) from $($session.Cwd)"
    if ($IsLinux) {
        # Each terminal must outlive the login service. Pass literal arguments, not a shell command.
        & systemd-run --user --quiet --collect --service-type=exec --expand-environment=no -- `
            wezterm start --always-new-process --cwd $session.Cwd -- $mise exec -- pi --session $session.Path
    } else {
        $command = '$ErrorActionPreference = ''Stop''; Set-Location -LiteralPath ''{0}''; & ''{1}'' exec -- pi --session ''{2}''' -f
            [CodeGeneration]::EscapeSingleQuotedStringContent($session.Cwd),
            [CodeGeneration]::EscapeSingleQuotedStringContent($mise),
            [CodeGeneration]::EscapeSingleQuotedStringContent($session.Path)
        $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command))
        & wt.exe -w new new-tab $executable -NoLogo -NoProfile -NoExit -EncodedCommand $encoded
    }
    if ($LASTEXITCODE -ne 0) { throw "Terminal failed with exit code $LASTEXITCODE." }
    Remove-Item -LiteralPath $session.Record
}
