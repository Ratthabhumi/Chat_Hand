param(
    [Parameter(Mandatory = $true)][string]$MonitorScript,
    [string]$ArtifactRoot,
    [Parameter(Mandatory = $true)][string]$StateFile,
    [string]$LeaseFile,
    [int]$PollSeconds = 2,
    [string]$Nonce = ''
)

# Visible-console host for the EIMS Agent Monitor TUI.
# Writes a process identity record before starting the TUI so the Chat_HAND
# gateway can validate ownership (PID + start time) before it ever closes it.

$ErrorActionPreference = 'Stop'
$self = Get-Process -Id $PID
$info = [ordered]@{
    pid       = $PID
    startedAt = $self.StartTime.ToUniversalTime().ToString('o')
    nonce     = $Nonce
    launchedAt = (Get-Date).ToUniversalTime().ToString('o')
}
$parent = Split-Path -Parent $StateFile
if ($parent) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
# Exclusive lease: the gateway uses this to prove the monitor is alive. Do not
# release it until the TUI exits.
$lease = $null
if ($LeaseFile) {
    $opened = $false
    for ($i = 0; $i -lt 10 -and -not $opened; $i++) {
        try {
            $lease = [IO.File]::Open($LeaseFile, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
            $opened = $true
        } catch {
            Start-Sleep -Milliseconds 100
        }
    }
    if (-not $opened) {
        throw "Monitor lease is already held: $LeaseFile"
    }
}
[IO.File]::WriteAllText($StateFile, ($info | ConvertTo-Json), (New-Object System.Text.UTF8Encoding($false)))

try {
    $invoke = @{ Dashboard = $true; PollSeconds = $PollSeconds }
    if ($ArtifactRoot) { $invoke.ArtifactRoot = $ArtifactRoot }
    & $MonitorScript @invoke
} finally {
    Remove-Item -LiteralPath $StateFile -Force -ErrorAction SilentlyContinue
    if ($lease) { $lease.Dispose() }
}
