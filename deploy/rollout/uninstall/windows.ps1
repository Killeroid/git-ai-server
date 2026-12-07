<#
.SYNOPSIS
  Removes what install-gitai.ps1 added on Windows (T45). Runs as SYSTEM or an administrator, for the logged-on user.

.DESCRIPTION
  Removes the logon task, our keys from the Claude Code managed settings (the backup of the file as it was before the
  rollout is restored when nothing else is left in it) and the OTel helper. Leaves %USERPROFILE%\.git-ai (config, sign-in,
  local data) unless -Purge. git-ai itself stays installed until -Purge.
  Exit codes: 0 success, 2 bad arguments, 4 a step failed. Not tested on Windows by the author.
#>
[CmdletBinding()]
param(
    [switch]$Purge,
    [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$PinTag = 'v1.7.7'
$LoginStartName = 'git-ai-login-start-windows.ps1'
$LoginStartSha256 = '717031356ba2231c322b2950c63f51d22fd6d28fef5d55da49bf1a56556e2340'
$ReleaseBaseUrl = if ($env:GITAI_RELEASE_BASE_URL) { $env:GITAI_RELEASE_BASE_URL } else { 'https://github.com/git-ai-project/git-ai/releases/download' }
$ProgramFilesDir = if ($env:ProgramW6432) { $env:ProgramW6432 } else { $env:ProgramFiles }
$ManagedSettingsPath = Join-Path $ProgramFilesDir 'ClaudeCode\managed-settings.json'
$HelperDir = Join-Path $ProgramFilesDir 'gitai'
$HelperPath = Join-Path $HelperDir 'gitai-otel-helper.exe'
$LogDir = Join-Path $env:ProgramData 'gitai'
$LogFile = Join-Path $LogDir 'rollout.log'
$RunDir = Join-Path $LogDir 'run'
$Ours = @('CLAUDE_CODE_ENABLE_TELEMETRY', 'OTEL_METRICS_EXPORTER', 'OTEL_LOGS_EXPORTER', 'OTEL_EXPORTER_OTLP_PROTOCOL',
    'OTEL_EXPORTER_OTLP_ENDPOINT', 'OTEL_EXPORTER_OTLP_HEADERS', 'OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE',
    'OTEL_METRICS_INCLUDE_REPOSITORY', 'OTEL_LOG_USER_PROMPTS', 'OTEL_LOG_ASSISTANT_RESPONSES', 'OTEL_LOG_RAW_API_BODIES',
    'OTEL_LOG_TOOL_CONTENT', 'CLAUDE_CODE_OTEL_HEADERS_HELPER_DEBOUNCE_MS')

function Write-Log([string]$Step, [string]$State, [string]$Detail = '') {
    $line = "[gitai-rollout] ${Step}: $State $Detail"
    Write-Output $line
    try {
        if (-not (Test-Path -LiteralPath $LogDir)) { New-Item -ItemType Directory -Path $LogDir -Force | Out-Null }
        Add-Content -LiteralPath $LogFile -Value $line -Encoding UTF8
    } catch {
        # The log file is a convenience; stdout is the record Intune keeps.
        $null = $_
    }
}

function Exit-Rollout([int]$Code, [string]$Step, [string]$Detail) {
    Write-Log $Step 'fail' $Detail
    exit $Code
}

# BEGIN shared (identical in install-gitai.ps1 and uninstall/windows.ps1; tests/test_static.sh compares the copies)
function Test-BaseUrl([string]$Url) {
    if ($Url.Length -gt 253) { return $false }
    $m = [regex]::Match($Url, '^https://([A-Za-z0-9.-]+)(:([0-9]{1,5}))?((/[A-Za-z0-9._~-]+)*)$')
    if (-not $m.Success) { return $false }
    $hostName = $m.Groups[1].Value
    if ($hostName.StartsWith('.') -or $hostName.EndsWith('.') -or $hostName.Contains('..')) { return $false }
    foreach ($label in $hostName.Split('.')) {
        if ($label.StartsWith('-') -or $label.EndsWith('-')) { return $false }
    }
    if ($m.Groups[3].Success) {
        $port = [int]$m.Groups[3].Value
        if ($port -lt 1 -or $port -gt 65535) { return $false }
    }
    foreach ($segment in $m.Groups[4].Value.Split('/')) {
        if ($segment -eq '.' -or $segment -eq '..') { return $false }
    }
    return $true
}

function Get-LoggedOnUser {
    $name = (Get-CimInstance -ClassName Win32_ComputerSystem).UserName
    if ([string]::IsNullOrWhiteSpace($name)) { return $null }
    $sid = ([System.Security.Principal.NTAccount]$name).Translate([System.Security.Principal.SecurityIdentifier]).Value
    $profilePath = (Get-CimInstance -ClassName Win32_UserProfile | Where-Object { $_.SID -eq $sid }).LocalPath
    if ([string]::IsNullOrWhiteSpace($profilePath)) { return $null }
    return [pscustomobject]@{ Name = $name; Profile = $profilePath }
}

# Runs PowerShell text as the logged-on user (unelevated, in their session) through a one-shot scheduled task, because
# the pinned upstream scripts refuse to run elevated. Returns the exit code; the text's output goes to $OutFile.
function Invoke-AsUser([string]$UserName, [string]$ScriptText, [int]$TimeoutSeconds = 600) {
    if (-not (Test-Path -LiteralPath $RunDir)) { New-Item -ItemType Directory -Path $RunDir -Force | Out-Null }
    & icacls.exe $RunDir /grant "${UserName}:(OI)(CI)M" | Out-Null
    $id = [guid]::NewGuid().ToString('N')
    $scriptPath = Join-Path $RunDir "$id.ps1"
    $codePath = Join-Path $RunDir "$id.code"
    $outPath = Join-Path $RunDir "$id.out"
    $body = "`$ErrorActionPreference = 'Stop'`r`n" +
        "try {`r`n& {`r`n$ScriptText`r`n} *>> '$outPath'`r`n`$code = 0 } catch { `$_ | Out-String | Add-Content -LiteralPath '$outPath'; `$code = 1 }`r`n" +
        "Set-Content -LiteralPath '$codePath' -Value `$code`r`n"
    Set-Content -LiteralPath $scriptPath -Value $body -Encoding UTF8
    $taskName = "gitai-rollout-$id"
    $action = New-ScheduledTaskAction -Execute 'powershell.exe' `
        -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$scriptPath`""
    $principal = New-ScheduledTaskPrincipal -UserId $UserName -LogonType Interactive -RunLevel Limited
    try {
        Register-ScheduledTask -TaskName $taskName -Action $action -Principal $principal -Force | Out-Null
        Start-ScheduledTask -TaskName $taskName
        $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
        while (-not (Test-Path -LiteralPath $codePath) -and (Get-Date) -lt $deadline) { Start-Sleep -Seconds 1 }
        if (-not (Test-Path -LiteralPath $codePath)) { return 4 }
        $code = [int](Get-Content -LiteralPath $codePath -Raw).Trim()
        if (Test-Path -LiteralPath $outPath) { Get-Content -LiteralPath $outPath | ForEach-Object { [Console]::Out.WriteLine("  $_") } }
        return $code
    } finally {
        Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $scriptPath, $codePath, $outPath -Force -ErrorAction SilentlyContinue
    }
}

function ConvertTo-Ordered($Value) {
    if ($Value -is [System.Management.Automation.PSCustomObject]) {
        $d = [ordered]@{}
        foreach ($p in $Value.PSObject.Properties) { $d[$p.Name] = ConvertTo-Ordered $p.Value }
        return $d
    }
    if ($Value -is [System.Collections.IList]) {
        $items = @(foreach ($v in $Value) { ConvertTo-Ordered $v })
        return , $items
    }
    return $Value
}

function Read-JsonFile([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) { return $null }
    $parsed = Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($parsed -isnot [System.Management.Automation.PSCustomObject]) { throw "$Path is not a JSON object" }
    return ConvertTo-Ordered $parsed
}

function Write-JsonFile([string]$Path, $Data) {
    $dir = Split-Path -Parent $Path
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $text = (ConvertTo-Json -InputObject $Data -Depth 20) + "`n"
    [System.IO.File]::WriteAllText($Path, $text, (New-Object System.Text.UTF8Encoding($false)))
}

function Get-JsonText($Data) { return ConvertTo-Json -InputObject $Data -Depth 20 -Compress }

function Get-Sha256([string]$Path) {
    return (Get-FileHash -Algorithm SHA256 -LiteralPath $Path).Hash.ToLowerInvariant()
}
# END shared

if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Exit-Rollout 2 'args' 'run as SYSTEM or an administrator'
}
$user = Get-LoggedOnUser
if ($null -eq $user) { Exit-Rollout 4 'logged-on-user' 'no user is logged on' }
$gitAiExe = Join-Path $user.Profile '.git-ai\bin\git-ai.exe'
Write-Log 'args' 'ok' "user=$($user.Name) purge=$($Purge.IsPresent) dry_run=$($DryRun.IsPresent)"

# 1. Background service: upstream's own --uninstall (checksum checked first).
if ($DryRun) {
    Write-Log 'login-start' 'ok' 'dry-run: would remove the logon task'
} else {
    $loginText = @"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
`$tmp = Join-Path `$env:TEMP 'gitai-login-start.ps1'
Invoke-WebRequest -UseBasicParsing -Uri '$ReleaseBaseUrl/$PinTag/$LoginStartName' -OutFile `$tmp
if ((Get-FileHash -Algorithm SHA256 -LiteralPath `$tmp).Hash.ToLowerInvariant() -ne '$LoginStartSha256') { Remove-Item `$tmp -Force; throw 'login-start checksum differs from the pinned file' }
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File `$tmp --uninstall
Remove-Item `$tmp -Force
"@
    $code = Invoke-AsUser $user.Name $loginText
    if ($code -eq 0) {
        Write-Log 'login-start' 'ok' 'upstream login-start removed'
    } else {
        Unregister-ScheduledTask -TaskPath '\GitAI\' -TaskName 'Start bg at logon' -Confirm:$false -ErrorAction SilentlyContinue
        Write-Log 'login-start' 'WARN' 'could not run the pinned login-start script; removed the task directly'
    }
}

# 2. Managed settings: drop our keys; restore the pre-rollout backup when nothing else is left.
if ($DryRun) {
    Write-Log 'managed-settings' 'ok' "dry-run: would remove our keys from $ManagedSettingsPath"
} elseif (Test-Path -LiteralPath $ManagedSettingsPath) {
    try {
        $data = Read-JsonFile $ManagedSettingsPath
        $envMap = [ordered]@{}
        if ($data.Contains('env') -and $data['env'] -is [System.Collections.IDictionary]) {
            foreach ($k in $data['env'].Keys) { if ($Ours -notcontains $k) { $envMap[$k] = $data['env'][$k] } }
        }
        $data.Remove('otelHeadersHelper')
        $data.Remove('env')
        if ($envMap.Count -gt 0) { $data['env'] = $envMap }
        $preRollout = @(Get-ChildItem -LiteralPath (Split-Path -Parent $ManagedSettingsPath) -Filter 'managed-settings.json.bak-*' |
                Sort-Object Name | Where-Object {
                    $old = Read-JsonFile $_.FullName
                    $oldEnv = if ($old.Contains('env') -and $old['env'] -is [System.Collections.IDictionary]) { @($old['env'].Keys) } else { @() }
                    -not $old.Contains('otelHeadersHelper') -and -not (@($oldEnv | Where-Object { $Ours -contains $_ }).Count -gt 0)
                })
        if ($data.Count -gt 0) {
            Write-JsonFile $ManagedSettingsPath $data
            $result = 'pruned'
        } elseif ($preRollout.Count -gt 0) {
            Copy-Item -LiteralPath $preRollout[0].FullName -Destination $ManagedSettingsPath -Force
            $result = "restored $($preRollout[0].Name)"
        } else {
            Remove-Item -LiteralPath $ManagedSettingsPath -Force
            $result = 'removed'
        }
    } catch {
        Exit-Rollout 4 'managed-settings' "cannot edit ${ManagedSettingsPath}: $($_.Exception.Message)"
    }
    Write-Log 'managed-settings' 'ok' $result
} else {
    Write-Log 'managed-settings' 'ok' 'no managed settings file'
}

# 3. Helper.
if ($DryRun) {
    Write-Log 'helper' 'ok' "dry-run: would remove $HelperPath"
} else {
    Remove-Item -LiteralPath $HelperPath -Force -ErrorAction SilentlyContinue
    Write-Log 'helper' 'ok' "removed $HelperPath"
}

# 4. -Purge: hooks and the whole .git-ai.
if ($Purge -and -not $DryRun) {
    if (Test-Path -LiteralPath $gitAiExe) {
        $null = Invoke-AsUser $user.Name "& '$gitAiExe' bg shutdown; & '$gitAiExe' uninstall" 120
    }
    Remove-Item -LiteralPath (Join-Path $user.Profile '.git-ai') -Recurse -Force -ErrorAction SilentlyContinue
    Get-ChildItem -LiteralPath (Split-Path -Parent $ManagedSettingsPath) -Filter 'managed-settings.json.bak-*' -ErrorAction SilentlyContinue |
        Remove-Item -Force -ErrorAction SilentlyContinue
    Write-Log 'purge' 'ok' "removed $(Join-Path $user.Profile '.git-ai')"
} else {
    Write-Log 'purge' 'ok' "kept $(Join-Path $user.Profile '.git-ai') (use -Purge to remove it)"
}
Write-Log 'complete' 'ok' 'uninstalled'
exit 0
