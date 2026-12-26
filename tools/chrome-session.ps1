$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$env:NO_UPDATE_NOTIFIER = '1'
Set-Location -LiteralPath $env:DEV_ROOT

function Initialize-NativeProcess {
    if ('ChromeSessionNativeProcess' -as [type]) { return }
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class ChromeSessionNativeProcess {
    const int STARTF_USESHOWWINDOW = 0x00000001;
    const short SW_SHOWMINNOACTIVE = 7;
    const uint CREATE_NO_WINDOW = 0x08000000;
    const uint INFINITE = 0xFFFFFFFF;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFO {
        public int cb;
        public string lpReserved, lpDesktop, lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2;
        public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_INFORMATION {
        public IntPtr hProcess, hThread;
        public int dwProcessId, dwThreadId;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcess(string app, string cmd, IntPtr pa, IntPtr ta, bool inherit,
        uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForSingleObject(IntPtr handle, uint timeoutMs);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetExitCodeProcess(IntPtr handle, out uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr handle);

    public static void LaunchMinimized(string executable) {
        var si = new STARTUPINFO { cb = Marshal.SizeOf<STARTUPINFO>(), dwFlags = STARTF_USESHOWWINDOW, wShowWindow = SW_SHOWMINNOACTIVE };
        if (!CreateProcess(executable, "\"" + executable + "\"", IntPtr.Zero, IntPtr.Zero, false, 0, IntPtr.Zero, null, ref si, out var pi))
            throw new Win32Exception(Marshal.GetLastWin32Error());
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
    }

    public static int RunHidden(string executable, string arguments, string workingDirectory) {
        var si = new STARTUPINFO { cb = Marshal.SizeOf<STARTUPINFO>() };
        var cmd = "\"" + executable + "\" " + arguments;
        if (!CreateProcess(executable, cmd, IntPtr.Zero, IntPtr.Zero, false, CREATE_NO_WINDOW, IntPtr.Zero, workingDirectory, ref si, out var pi))
            throw new Win32Exception(Marshal.GetLastWin32Error());
        try {
            if (WaitForSingleObject(pi.hProcess, INFINITE) != 0)
                throw new Win32Exception(Marshal.GetLastWin32Error());
            if (!GetExitCodeProcess(pi.hProcess, out var code))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            return unchecked((int)code);
        } finally {
            CloseHandle(pi.hThread);
            CloseHandle(pi.hProcess);
        }
    }
}
'@
}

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
        Initialize-NativeProcess
        if (-not (Get-Process chrome -ErrorAction Ignore | Where-Object { $_.MainWindowHandle -ne 0 })) {
            $chrome = Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe'
            [ChromeSessionNativeProcess]::LaunchMinimized($chrome)
            $deadline = [DateTime]::UtcNow.AddSeconds(15)
            do {
                Start-Sleep -Milliseconds 200
                $hasWindow = [bool](Get-Process chrome -ErrorAction Ignore | Where-Object { $_.MainWindowHandle -ne 0 })
                $sessions = playwright-cli list --all --json | ConvertFrom-Json
                $ready = $hasWindow -and [bool]($sessions.channelSessions | Where-Object { $_.channel -ceq 'chrome' -and $_.endpoint })
            } while (-not $ready -and [DateTime]::UtcNow -lt $deadline)
            if (-not $ready) {
                throw 'Timed out waiting for Chrome remote debugging window.'
            }
        }
        # Run without handle inheritance so the detached cliDaemon does not hold callers' stdout pipes open.
        $attachArgs = '-NoProfile -Command "& playwright-cli -s=chrome attach --cdp=remote-debugging://chrome --json"'
        $code = [ChromeSessionNativeProcess]::RunHidden([Environment]::ProcessPath, $attachArgs, $env:DEV_ROOT)
        if ($code -ne 0) {
            throw "playwright-cli attach failed with exit code $code."
        }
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
