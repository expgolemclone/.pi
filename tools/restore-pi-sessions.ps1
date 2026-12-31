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
$shutdownMs = ([DateTimeOffset]$shutdown).ToUnixTimeMilliseconds()
$seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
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
    # five-second heartbeats when Windows terminates the process abruptly.
    $until = $file.LastWriteTimeUtc
    if ($file.Name -notlike '*.closed.json') { $until = $until.AddSeconds(15) }
    if ($record.since -gt $shutdownMs -or $until -lt $shutdown -or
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
$powerShell = & $mise which pwsh
if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $powerShell -PathType Leaf)) {
    throw 'Could not resolve mise-managed PowerShell.'
}
foreach ($session in $sessions) {
    $command = '$ErrorActionPreference = ''Stop''; Set-Location -LiteralPath ''{0}''; & ''{1}'' exec -- pi --session ''{2}''' -f
        [CodeGeneration]::EscapeSingleQuotedStringContent($session.Cwd),
        [CodeGeneration]::EscapeSingleQuotedStringContent($mise),
        [CodeGeneration]::EscapeSingleQuotedStringContent($session.Path)
    $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command))
    Write-Output "Resuming $($session.Path) from $($session.Cwd)"
    & wt.exe -w new new-tab $powerShell -NoLogo -NoProfile -NoExit -EncodedCommand $encoded
    if ($LASTEXITCODE -ne 0) { throw "Windows Terminal failed with exit code $LASTEXITCODE." }
    Remove-Item -LiteralPath $session.Record
}
