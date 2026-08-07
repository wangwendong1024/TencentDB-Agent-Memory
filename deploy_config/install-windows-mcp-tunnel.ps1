#requires -Version 5.1

[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$')]
    [string]$Name,

    [string]$RemoteHost,

    [string]$RemoteUser,

    [ValidateRange(1, 65535)]
    [int]$SshPort = 22,

    [ValidateRange(1, 65535)]
    [int]$LocalPort = 18420,

    [string]$RemoteBindHost = '127.0.0.1',

    [ValidateRange(1, 65535)]
    [int]$RemoteBindPort = 18420,

    [string]$IdentityFile = (Join-Path $HOME '.ssh\id_ed25519'),

    [ValidateSet('yes', 'accept-new')]
    [string]$HostKeyPolicy = 'accept-new',

    [ValidatePattern('^/[^\s]*$')]
    [string]$HealthPath = '/health',

    [ValidateRange(10, 300)]
    [int]$StartupTimeoutSec = 60,

    [switch]$Status,

    [switch]$Uninstall
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Invoke-NativeCommand {
    param(
        [Parameter(Mandatory = $true)]
        [string]$FilePath,

        [Parameter(Mandatory = $true)]
        [string[]]$Arguments,

        [Parameter(Mandatory = $true)]
        [string]$FailureMessage
    )

    & $FilePath @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "$FailureMessage (exit code $LASTEXITCODE)"
    }
}

function Test-TcpListener {
    param(
        [Parameter(Mandatory = $true)]
        [string]$HostName,

        [Parameter(Mandatory = $true)]
        [int]$Port,

        [int]$TimeoutMs = 1000
    )

    $client = [Net.Sockets.TcpClient]::new()
    try {
        $connect = $client.BeginConnect($HostName, $Port, $null, $null)
        if (-not $connect.AsyncWaitHandle.WaitOne($TimeoutMs, $false)) {
            return $false
        }
        $client.EndConnect($connect)
        return $true
    }
    catch {
        return $false
    }
    finally {
        $client.Dispose()
    }
}

function Test-HealthEndpoint {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Url
    )

    try {
        $response = Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec 3
        return $response.StatusCode -eq 200
    }
    catch {
        return $false
    }
}

$taskName = "DreamList-MCP-Tunnel-$Name"
$taskRoot = Join-Path $env:LOCALAPPDATA 'DreamList\McpTunnel'
$stateRoot = Join-Path $taskRoot $Name
$stateRootFull = [IO.Path]::GetFullPath($stateRoot)
$taskRootFull = [IO.Path]::GetFullPath($taskRoot).TrimEnd('\') + '\'

if (-not $stateRootFull.StartsWith($taskRootFull, [StringComparison]::OrdinalIgnoreCase)) {
    throw "Refusing to use state path outside $taskRootFull"
}

$configPath = Join-Path $stateRootFull 'ssh_config'
$logPath = Join-Path $stateRootFull 'ssh.log'
$statePath = Join-Path $stateRootFull 'state.json'
$hostAlias = "dreamlist-mcp-$Name"

if ($Status -and $Uninstall) {
    throw 'Choose either -Status or -Uninstall, not both'
}

if ($Status) {
    if (Test-Path -LiteralPath $statePath -PathType Leaf) {
        $savedState = Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json
        $LocalPort = [int]$savedState.local_port
        $HealthPath = [string]$savedState.health_path
    }

    $healthUrl = "http://127.0.0.1:$LocalPort$HealthPath"
    $existingTask = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    $taskInfo = if ($null -ne $existingTask) {
        Get-ScheduledTaskInfo -TaskName $taskName
    }
    else {
        $null
    }

    [pscustomobject]@{
        Name = $Name
        Installed = $null -ne $existingTask
        State = if ($null -ne $existingTask) { [string]$existingTask.State } else { 'NotInstalled' }
        LastTaskResult = if ($null -ne $taskInfo) { $taskInfo.LastTaskResult } else { $null }
        TcpReachable = Test-TcpListener -HostName '127.0.0.1' -Port $LocalPort
        Health = if (Test-HealthEndpoint -Url $healthUrl) { 'passed' } else { 'failed' }
        Url = "http://127.0.0.1:$LocalPort/mcp"
        StatePath = $statePath
    }
    return
}

if ($Uninstall) {
    $existingTask = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if ($null -ne $existingTask) {
        Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
    }

    if (Test-Path -LiteralPath $stateRootFull) {
        Remove-Item -LiteralPath $stateRootFull -Recurse -Force
    }

    Write-Output "Removed persistent MCP tunnel: $Name"
    return
}

if ([string]::IsNullOrWhiteSpace($RemoteHost) -or [string]::IsNullOrWhiteSpace($RemoteUser)) {
    throw '-RemoteHost and -RemoteUser are required for install or repair'
}

$sshCommand = Get-Command ssh.exe -ErrorAction Stop
$currentUser = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$healthUrl = "http://127.0.0.1:$LocalPort$HealthPath"

$identityPath = [IO.Path]::GetFullPath($IdentityFile)
if (-not (Test-Path -LiteralPath $identityPath -PathType Leaf)) {
    throw "SSH identity file does not exist: $identityPath"
}

New-Item -ItemType Directory -Path $stateRootFull -Force | Out-Null
$sshIdentity = $identityPath.Replace('\', '/')
$sshConfig = @"
Host $hostAlias
    HostName $RemoteHost
    User $RemoteUser
    Port $SshPort
    IdentityFile "$sshIdentity"
    IdentitiesOnly yes
    BatchMode yes
    StrictHostKeyChecking $HostKeyPolicy
    ExitOnForwardFailure yes
    ServerAliveInterval 30
    ServerAliveCountMax 3
    TCPKeepAlive yes
    LocalForward 127.0.0.1:$LocalPort $RemoteBindHost`:$RemoteBindPort
"@
[IO.File]::WriteAllText($configPath, $sshConfig, [Text.UTF8Encoding]::new($false))

$savedState = [ordered]@{
    schema_version = 1
    name = $Name
    remote_host = $RemoteHost
    remote_user = $RemoteUser
    ssh_port = $SshPort
    local_port = $LocalPort
    remote_bind_host = $RemoteBindHost
    remote_bind_port = $RemoteBindPort
    health_path = $HealthPath
}
[IO.File]::WriteAllText(
    $statePath,
    ($savedState | ConvertTo-Json),
    [Text.UTF8Encoding]::new($false)
)

$existingTask = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($null -ne $existingTask) {
    Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    $releaseDeadline = [DateTime]::UtcNow.AddSeconds(10)
    while ((Test-TcpListener -HostName '127.0.0.1' -Port $LocalPort) -and
        [DateTime]::UtcNow -lt $releaseDeadline) {
        Start-Sleep -Milliseconds 250
    }
}

if (Test-TcpListener -HostName '127.0.0.1' -Port $LocalPort) {
    throw "Local port $LocalPort is still occupied; refusing to register a duplicate tunnel"
}

Invoke-NativeCommand -FilePath $sshCommand.Source -Arguments @(
    '-F', $configPath,
    '-o', 'ClearAllForwardings=yes',
    '-o', 'ConnectTimeout=10',
    $hostAlias,
    'exit'
) -FailureMessage 'SSH authentication or host-key verification failed'

$sshArguments = "-N -F `"$configPath`" -E `"$logPath`" $hostAlias"
$action = New-ScheduledTaskAction -Execute $sshCommand.Source -Argument $sshArguments
$logonTrigger = New-ScheduledTaskTrigger -AtLogOn -User $currentUser
$watchdogTrigger = New-ScheduledTaskTrigger `
    -Once `
    -At (Get-Date).AddMinutes(1) `
    -RepetitionInterval (New-TimeSpan -Minutes 1) `
    -RepetitionDuration (New-TimeSpan -Days 3650)
$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -RestartCount 999 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId $currentUser -LogonType Interactive -RunLevel Limited
$task = New-ScheduledTask `
    -Action $action `
    -Trigger @($logonTrigger, $watchdogTrigger) `
    -Settings $settings `
    -Principal $principal

Register-ScheduledTask -TaskName $taskName -InputObject $task -Force | Out-Null
Start-ScheduledTask -TaskName $taskName

$deadline = [DateTime]::UtcNow.AddSeconds($StartupTimeoutSec)
do {
    if ((Test-TcpListener -HostName '127.0.0.1' -Port $LocalPort) -and
        (Test-HealthEndpoint -Url $healthUrl)) {
        $taskInfo = Get-ScheduledTaskInfo -TaskName $taskName
        [pscustomobject]@{
            Name = $Name
            TaskName = $taskName
            State = (Get-ScheduledTask -TaskName $taskName).State
            LastTaskResult = $taskInfo.LastTaskResult
            Url = "http://127.0.0.1:$LocalPort/mcp"
            Health = 'passed'
            Persistent = $true
        }
        return
    }
    Start-Sleep -Seconds 2
} while ([DateTime]::UtcNow -lt $deadline)

$logTail = @()
if (Test-Path -LiteralPath $logPath) {
    $logTail = Get-Content -LiteralPath $logPath -Tail 20
}
throw "Persistent tunnel did not become healthy at $healthUrl. SSH log tail: $($logTail -join ' | ')"
