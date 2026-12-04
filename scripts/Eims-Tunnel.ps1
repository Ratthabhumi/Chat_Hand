[CmdletBinding()]
param(
    [ValidateSet('Setup', 'Doctor', 'Run', 'Status', 'Stop', 'Restart')][string]$Action = 'Status',
    [string]$TunnelId,
    [string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'ChatHandTunnel'),
    [string]$KeyFile
)
$ErrorActionPreference = 'Stop'

# Reuses the existing OpenAI Secure MCP Tunnel "Chat_Hand" (no new tunnel is
# created) and attaches the workspace-bound Chat_Hand control plane as its MCP
# server. The runtime API key is read from the environment or from a local file
# and is never printed.

$repo = Split-Path $PSScriptRoot -Parent
$version = 'v0.0.21'
$expectedZipSha256 = '2faf80ae62b58485fcef534cd3f78cd8b82e71cb04d14c2a5c73dbb4eb6c575a'
$zipName = "tunnel-client-$version-windows-amd64.zip"
$downloadUrl = "https://github.com/openai/tunnel-client/releases/download/$version/$zipName"
$exePath = Join-Path $InstallDir 'tunnel-client.exe'
$profileDir = Join-Path $InstallDir 'profile'
$profileName = 'eims-local'
$tunnelIdFile = Join-Path $InstallDir 'tunnel-id.txt'
$defaultKeyFile = Join-Path $InstallDir 'control-plane-api-key.txt'
$healthUrlFile = Join-Path $InstallDir 'health.url'
$runLog = Join-Path $InstallDir 'run.out.log'
$runErr = Join-Path $InstallDir 'run.err.log'

function Write-Step([string]$text) { Write-Host "==> $text" }

function Protect-InstallDir {
    if (-not (Test-Path -LiteralPath $InstallDir)) {
        New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
    }
    try {
        $acl = Get-Acl -LiteralPath $InstallDir
        $acl.SetAccessRuleProtection($true, $false)
        $rule = New-Object System.Security.AccessControl.FileSystemAccessRule(
            "$env:USERDOMAIN\$env:USERNAME", 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
        $acl.AddAccessRule($rule)
        $system = New-Object System.Security.AccessControl.FileSystemAccessRule(
            'NT AUTHORITY\SYSTEM', 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
        $acl.AddAccessRule($system)
        Set-Acl -LiteralPath $InstallDir -AclObject $acl
    } catch {
        Write-Warning "Could not tighten ACLs on $InstallDir : $($_.Exception.Message)"
    }
}

function Protect-StateDir {
    # Audit records, job artifacts and approval files must not inherit broad
    # group read access (for example Mew\CodexSandboxUsers on this host).
    #
    # Set the DACL on the directory only and let inheritable ACEs propagate to
    # children. Do NOT run a recursive icacls /T: replacing DACLs on files that
    # a running process has open can leave them unreadable (observed during the
    # V4 audit), which would also break audit writes.
    $stateDir = Join-Path $env:LOCALAPPDATA 'ChatHandControlPlane'
    if (-not (Test-Path -LiteralPath $stateDir)) {
        New-Item -ItemType Directory -Path $stateDir -Force | Out-Null
    }
    try {
        $identity = "$env:USERDOMAIN\$env:USERNAME"
        # Directory-only: existing children keep inheritance and update through
        # normal propagation. A recursive /T on open files is unsafe.
        & icacls $stateDir /inheritance:r /grant:r "${identity}:(OI)(CI)F" /grant:r "NT AUTHORITY\SYSTEM:(OI)(CI)F" | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "icacls exit $LASTEXITCODE" }
    } catch {
        Write-Warning "Could not tighten ACLs on ${stateDir}: $($_.Exception.Message)"
    }
}

function Install-TunnelClient {
    Protect-InstallDir
    if (Test-Path -LiteralPath $exePath) {
        $installed = (& $exePath --version 2>&1 | Out-String).Trim()
        Write-Step "tunnel-client already present: $installed"
        return
    }
    Write-Step "Downloading tunnel-client $version (official release)"
    $zipPath = Join-Path $InstallDir $zipName
    Invoke-WebRequest -Uri $downloadUrl -OutFile $zipPath -UseBasicParsing
    $actual = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLower()
    if ($actual -ne $expectedZipSha256) {
        Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue
        throw "tunnel-client archive SHA256 mismatch. Refusing to install."
    }
    $expand = Join-Path $InstallDir 'expand'
    Remove-Item -LiteralPath $expand -Recurse -Force -ErrorAction SilentlyContinue
    Expand-Archive -LiteralPath $zipPath -DestinationPath $expand -Force
    $found = Get-ChildItem -LiteralPath $expand -Recurse -Filter 'tunnel-client.exe' | Select-Object -First 1
    if (-not $found) { throw 'tunnel-client.exe not found in the official archive.' }
    Move-Item -LiteralPath $found.FullName -Destination $exePath -Force
    Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $expand -Recurse -Force -ErrorAction SilentlyContinue
    Write-Step "Installed $exePath"
}

function Get-TunnelId {
    if ($TunnelId) {
        Set-Content -LiteralPath $tunnelIdFile -Value $TunnelId.Trim() -NoNewline
        return $TunnelId.Trim()
    }
    if (Test-Path -LiteralPath $tunnelIdFile) {
        $value = (Get-Content -LiteralPath $tunnelIdFile -Raw).Trim()
        if ($value -match '^tunnel_[a-z0-9_]{8,}$') { return $value }
        throw "Invalid tunnel id stored in $tunnelIdFile"
    }
    throw "Tunnel id not configured. Copy the ID of the existing 'Chat_Hand' tunnel from https://platform.openai.com/settings/organization/tunnels and run: .\scripts\Eims-Tunnel.ps1 -Action Setup -TunnelId tunnel_... (stored locally, never commit it)."
}

function Ensure-Profile {
    $yaml = Join-Path $profileDir "$profileName.yaml"
    if (Test-Path -LiteralPath $yaml) { return }
    $id = Get-TunnelId
    $node = (Get-Command node -ErrorAction Stop).Source
    $mcpCommand = 'node ' + ((Join-Path $repo 'gateway\control-plane.mjs').Replace('\', '/'))
    if ($mcpCommand -match '\s' -and $mcpCommand -notmatch '^node\s+\S+$') {
        throw "Unexpected MCP command: $mcpCommand"
    }
    Write-Step "Creating tunnel-client profile '$profileName'"
    & $exePath init --sample sample_mcp_stdio_local --profile $profileName --tunnel-id $id --mcp-command $mcpCommand --profile-dir $profileDir
    if ($LASTEXITCODE -ne 0) { throw 'tunnel-client init failed.' }
    Write-Step "Profile written to $yaml"
}

function Set-HealthListenerEphemeral {
    # A fixed 127.0.0.1:8080 listener collides with other local apps. The
    # supported alternative is an ephemeral loopback port plus a url_file that
    # publishes the resolved /healthz, /readyz, /metrics and /ui base URL.
    $yaml = Join-Path $profileDir "$profileName.yaml"
    if (-not (Test-Path -LiteralPath $yaml)) { throw "Profile missing at $yaml; run -Action Setup first." }
    $lines = [IO.File]::ReadAllLines($yaml)
    $out = New-Object System.Collections.Generic.List[string]
    $patched = $false
    $urlWritten = $false
    foreach ($line in $lines) {
        if ($line -match '^(\s*)listen_addr:\s*') {
            $indent = $Matches[1]
            $out.Add($indent + 'listen_addr: "127.0.0.1:0"')
            if (-not $urlWritten) {
                $out.Add($indent + 'url_file: "' + $healthUrlFile.Replace('\', '/') + '"')
                $urlWritten = $true
            }
            $patched = $true
        } elseif ($line -match '^\s*#?\s*url_file:') {
            # Drop commented or previously written url_file lines; one is re-added above.
            continue
        } else {
            $out.Add($line)
        }
    }
    if (-not $patched) { throw 'health.listen_addr not found in profile; refusing to guess.' }
    [IO.File]::WriteAllLines($yaml, $out, (New-Object System.Text.UTF8Encoding($false)))
}

function Set-StdioInitializedShim {
    # Prevent HTTP 409 / -32002 "MCP server is not initialized" races when a
    # remote MCP host (e.g. ChatGPT) fires parallel tool calls over a single
    # shared stdio child. Without this shim, any concurrent `initialize` resets
    # tunnel-client's stdio initializationReady flag until the caller's delayed
    # `notifications/initialized` arrives, causing overlapping `tools/call`
    # requests to be rejected with 409 before reaching control-plane.mjs.
    # With this shim enabled, tunnel-client sends `notifications/initialized`
    # and marks the stdio child ready atomically before releasing the stdio
    # lifecycle lock, and harmlessly suppresses the caller's duplicate later.
    $yaml = Join-Path $profileDir "$profileName.yaml"
    if (-not (Test-Path -LiteralPath $yaml)) { throw "Profile missing at $yaml; run -Action Setup first." }
    $lines = [IO.File]::ReadAllLines($yaml)
    $out = New-Object System.Collections.Generic.List[string]
    $inMcp = $false
    $written = $false
    foreach ($line in $lines) {
        if ($line -match '^mcp:\s*$') {
            $inMcp = $true
            $out.Add($line)
            $out.Add('  stdio_send_initialized_notification: true')
            $written = $true
            continue
        }
        if ($inMcp -and $line -match '^\S') {
            $inMcp = $false
        }
        if ($inMcp -and $line -match '^\s*#?\s*stdio_send_initialized_notification:') {
            continue
        }
        $out.Add($line)
    }
    if (-not $written) { throw 'mcp: section not found in profile; refusing to guess.' }
    [IO.File]::WriteAllLines($yaml, $out, (New-Object System.Text.UTF8Encoding($false)))
}

function Get-RuntimeKey {
    if ($env:CONTROL_PLANE_API_KEY) { return }
    $candidate = if ($KeyFile) { $KeyFile } else { $defaultKeyFile }
    if (Test-Path -LiteralPath $candidate) {
        $value = (Get-Content -LiteralPath $candidate -Raw).Trim()
        if ($value) {
            $env:CONTROL_PLANE_API_KEY = $value
            return
        }
    }
    throw "Runtime API key not available. Create a runtime key at https://platform.openai.com/settings/organization/api-keys , save it locally to $defaultKeyFile (do not paste it into chat or commit it), or set `$env:CONTROL_PLANE_API_KEY in this terminal only."
}

function Get-TunnelProcesses {
    Get-Process -Name tunnel-client -ErrorAction SilentlyContinue | Where-Object {
        try {
            $_.Path -and ([IO.Path]::GetFullPath($_.Path) -eq [IO.Path]::GetFullPath($exePath))
        } catch {
            $false
        }
    }
}

function Stop-TunnelProcess {
    $procs = @(Get-TunnelProcesses)
    if ($procs.Count -eq 0) {
        Write-Step 'No tunnel-client process for this profile is running.'
    } else {
        $procs | Stop-Process -Force
        Write-Step ("Stopped tunnel-client PID(s): " + (($procs | ForEach-Object { $_.Id }) -join ', '))
    }
    Start-Sleep -Milliseconds 800
    if (Test-Path -LiteralPath $healthUrlFile) {
        Remove-Item -LiteralPath $healthUrlFile -Force -ErrorAction SilentlyContinue
    }
}

function Wait-TunnelReady([int]$TimeoutSeconds = 45) {
    for ($i = 0; $i -lt $TimeoutSeconds; $i++) {
        if (Test-Path -LiteralPath $healthUrlFile) {
            $candidate = (Get-Content -LiteralPath $healthUrlFile -Raw).Trim()
            if ($candidate) {
                try {
                    $response = Invoke-WebRequest -Uri "$($candidate.TrimEnd('/'))/readyz" -UseBasicParsing -TimeoutSec 3
                    if ($response.StatusCode -eq 200 -and $response.Content.Trim() -eq 'ready') { return $candidate }
                } catch { }
            }
        }
        Start-Sleep -Milliseconds 1000
    }
    return $null
}

switch ($Action) {
    'Setup' {
        Install-TunnelClient
        Protect-StateDir
        Ensure-Profile
        Set-HealthListenerEphemeral
        Set-StdioInitializedShim
        Write-Step 'Next: place the runtime key locally, then run -Action Doctor'
    }
    'Doctor' {
        if (-not (Test-Path -LiteralPath $exePath)) { throw 'Run -Action Setup first.' }
        Ensure-Profile
        Set-HealthListenerEphemeral
        Set-StdioInitializedShim
        Get-RuntimeKey
        & $exePath --profile-dir $profileDir doctor --profile $profileName --explain
        exit $LASTEXITCODE
    }
    'Run' {
        if (-not (Test-Path -LiteralPath $exePath)) { throw 'Run -Action Setup first.' }
        Ensure-Profile
        Set-HealthListenerEphemeral
        Set-StdioInitializedShim
        Get-RuntimeKey
        # A stale URL from a dead process must never be reported as healthy.
        if (Test-Path -LiteralPath $healthUrlFile) { Remove-Item -LiteralPath $healthUrlFile -Force -ErrorAction SilentlyContinue }
        Protect-StateDir
        $env:CONTROL_PLANE_TUNNEL_ID = Get-TunnelId
        $env:CHATHAND_TUNNEL_HEALTH_FILE = $healthUrlFile
        $env:MCP_STDIO_SEND_INITIALIZED_NOTIFICATION = 'true'
        Write-Step "Starting tunnel (profile $profileName). Keep this window open."
        Write-Step "Health URL is written to $healthUrlFile (ephemeral loopback port)."
        & $exePath --profile-dir $profileDir run --profile $profileName
        exit $LASTEXITCODE
    }
    'Stop' {
        Stop-TunnelProcess
        [pscustomobject]@{ action = 'Stop'; running = @(Get-TunnelProcesses).Count; healthUrlPresent = (Test-Path -LiteralPath $healthUrlFile) } | ConvertTo-Json
    }
    'Restart' {
        if (-not (Test-Path -LiteralPath $exePath)) { throw 'Run -Action Setup first.' }
        Ensure-Profile
        Set-HealthListenerEphemeral
        Set-StdioInitializedShim
        Get-RuntimeKey
        Stop-TunnelProcess
        Protect-StateDir
        Start-Process -FilePath powershell.exe -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $PSCommandPath, '-Action', 'Run') -WindowStyle Hidden -RedirectStandardOutput $runLog -RedirectStandardError $runErr | Out-Null
        $base = Wait-TunnelReady 45
        if (-not $base) {
            $tail = if (Test-Path -LiteralPath $runErr) { (Get-Content -LiteralPath $runErr -Tail 10) -join "`n" } else { '' }
            throw "Tunnel did not become ready. Recent stderr:`n$tail"
        }
        [pscustomobject]@{ action = 'Restart'; ready = $true; healthBase = $base; running = @(Get-TunnelProcesses).Count } | ConvertTo-Json
    }
    'Status' {
        $result = [ordered]@{ action = 'Status'; tunnelProfileExists = (Test-Path -LiteralPath (Join-Path $profileDir "$profileName.yaml")); clientInstalled = (Test-Path -LiteralPath $exePath) }
        $base = 'http://127.0.0.1:8080'
        $result.healthFilePresent = (Test-Path -LiteralPath $healthUrlFile)
        if ($result.healthFilePresent) {
            $candidate = (Get-Content -LiteralPath $healthUrlFile -Raw).Trim()
            if ($candidate) { $base = $candidate.TrimEnd('/') }
        }
        $result.healthBase = $base
        $result.processCount = @(Get-TunnelProcesses).Count
        $result.stale = $false
        foreach ($endpoint in @('healthz', 'readyz')) {
            try {
                $response = Invoke-WebRequest -Uri "$base/$endpoint" -UseBasicParsing -TimeoutSec 3
                $result[$endpoint] = "HTTP $($response.StatusCode)"
            } catch {
                $result[$endpoint] = 'unreachable'
                if ($endpoint -eq 'readyz' -and $result.healthFilePresent) { $result.stale = $true }
            }
        }
        if ($result.clientInstalled) { $result.version = (& $exePath --version 2>&1 | Out-String).Trim() }
        $result | ConvertTo-Json
    }
}
