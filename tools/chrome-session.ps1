$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$env:NO_UPDATE_NOTIFIER = '1'
Set-Location C:/dev

# attach replaces an existing session. Serialize discovery and first attach across clients.
$lock = [Threading.Mutex]::new($false, 'Local\playwright-cli-chrome')
$null = $lock.WaitOne()
try {
    $sessions = playwright-cli list --all --json | ConvertFrom-Json
    if ('chrome' -cnotin $sessions.browsers.name -and 'chrome' -cnotin $sessions.servers.title) {
        if (Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
            Where-Object CommandLine -Match 'cliDaemon\.js"?\s+chrome\s+.*--cdp=') {
            throw 'Chrome is already attached but missing from the Playwright registry.'
        }
        if (-not (Get-Process chrome -ErrorAction Ignore | Where-Object { $_.MainWindowHandle -ne 0 })) {
            throw 'Open a regular Chrome window before attaching.'
        }
        $null = playwright-cli -s=chrome attach --cdp=remote-debugging://chrome --json
        $sessions = playwright-cli list --all --json | ConvertFrom-Json
    }
    $clients = @($sessions.browsers | Where-Object name -CEQ chrome)
    $servers = @($sessions.servers | Where-Object title -CEQ chrome)
    if ($clients.Count -ne 1 -or !$clients[0].attached -or $servers.Count -ne 1 -or
        !$servers[0].endpoint.StartsWith('\\.\pipe\')) {
        throw 'Expected one attached local Playwright session named chrome.'
    }
    $servers[0].endpoint
} finally {
    $lock.ReleaseMutex()
    $lock.Dispose()
}
