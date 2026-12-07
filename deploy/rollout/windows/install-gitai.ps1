<#
.SYNOPSIS
  git-ai Teams rollout for Windows, for Intune (T45). Runs as SYSTEM and acts for the logged-on user.

.DESCRIPTION
  Installs the pinned git-ai for the logged-on user, points it at the team server, registers the background service at
  logon, writes Claude Code managed settings with content logging off and installs the OTel helper.
  Exit codes: 0 success, 2 bad arguments, 3 download or checksum failure, 4 install step failed (also: nobody is logged
  on, so Intune should retry). Safe to re-run: every step checks its result first.
  Every step logs one line "[gitai-rollout] <step>: ok|fail <detail>" to stdout and to C:\ProgramData\gitai\rollout.log.
  Not tested on Windows by the author (no Windows machine in the build environment): see deploy/rollout/README.md.

.EXAMPLE
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File install-gitai.ps1 -BaseUrl https://gitai.example.com `
    -Settings helper -HelperUrl https://gitai.example.com/downloads/gitai-otel-helper/1.0.0/gitai-otel-helper-x86_64-pc-windows-msvc.exe `
    -HelperSha256 <64 hex>
#>
[CmdletBinding()]
param(
    [string]$BaseUrl = '',
    [string]$Settings = 'helper',
    [string]$SharedToken = '',
    [string]$EnvTag = 'laptop',
    [string]$HelperUrl = '',
    [string]$HelperSha256 = '',
    [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

# The release this kit was written for (deploy/client-config/releases): the server must offer the same tag.
$PinTag = 'v1.7.7'
$InstallPs1Sha256 = '283eab9f589d942a63fff6c0af9605609008af6faaceb8960f7d73ccb58cd436'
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

# ---- templates: the same JSON as deploy/client-config (OPS-013); only the endpoint values are substituted ----------
$ConfigTemplate = @'
{
  "api_base_url": "{{API_BASE_URL}}",
  "notes_backend": { "kind": "http" },
  "update_channel": "latest",
  "disable_version_checks": false,
  "disable_auto_updates": false,
  "custom_attributes": { "gitai_env": "{{GITAI_ENV}}" }
}
'@
$SettingsHelperTemplate = @'
{
  "env": {
    "CLAUDE_CODE_ENABLE_TELEMETRY": "1",
    "OTEL_METRICS_EXPORTER": "otlp",
    "OTEL_LOGS_EXPORTER": "otlp",
    "OTEL_EXPORTER_OTLP_PROTOCOL": "http/protobuf",
    "OTEL_EXPORTER_OTLP_ENDPOINT": "{{API_BASE_URL}}/v1/otlp",
    "OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE": "delta",
    "OTEL_METRICS_INCLUDE_REPOSITORY": "true",
    "OTEL_LOG_USER_PROMPTS": "0",
    "OTEL_LOG_ASSISTANT_RESPONSES": "0",
    "OTEL_LOG_RAW_API_BODIES": "0",
    "OTEL_LOG_TOOL_CONTENT": "0",
    "CLAUDE_CODE_OTEL_HEADERS_HELPER_DEBOUNCE_MS": "1500000"
  },
  "otelHeadersHelper": "{{OTEL_HELPER_COMMAND}}"
}
'@
$SettingsPilotTemplate = @'
{
  "env": {
    "CLAUDE_CODE_ENABLE_TELEMETRY": "1",
    "OTEL_METRICS_EXPORTER": "otlp",
    "OTEL_LOGS_EXPORTER": "otlp",
    "OTEL_EXPORTER_OTLP_PROTOCOL": "http/protobuf",
    "OTEL_EXPORTER_OTLP_ENDPOINT": "{{API_BASE_URL}}/v1/otlp",
    "OTEL_EXPORTER_OTLP_HEADERS": "Authorization=Bearer {{OTEL_SHARED_TOKEN}}",
    "OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE": "delta",
    "OTEL_METRICS_INCLUDE_REPOSITORY": "true",
    "OTEL_LOG_USER_PROMPTS": "0",
    "OTEL_LOG_ASSISTANT_RESPONSES": "0",
    "OTEL_LOG_RAW_API_BODIES": "0",
    "OTEL_LOG_TOOL_CONTENT": "0"
  }
}
'@
# Windows has a space in "Program Files", so the helper command quotes the path (JSON-escaped here).
$HelperCommand = '\"' + ($HelperPath -replace '\\', '\\') + '\" headers'
$ContentFlags = @('OTEL_LOG_USER_PROMPTS', 'OTEL_LOG_ASSISTANT_RESPONSES', 'OTEL_LOG_RAW_API_BODIES', 'OTEL_LOG_TOOL_CONTENT')

function Expand-Template([string]$Template, [hashtable]$Values) {
    $text = $Template
    foreach ($key in $Values.Keys) { $text = $text.Replace("{{$key}}", [string]$Values[$key]) }
    if ($text -match '\{\{[A-Z0-9_]+\}\}') { throw 'a placeholder was left unreplaced' }
    return ConvertTo-Ordered ($text | ConvertFrom-Json)
}

# Merges the rendered config into the user's config.json; returns 'changed' or 'unchanged'.
function Merge-Config([string]$Path, $New) {
    $current = Read-JsonFile $Path
    $out = [ordered]@{}
    if ($null -ne $current) { foreach ($k in $current.Keys) { $out[$k] = $current[$k] } }
    foreach ($key in 'api_base_url', 'notes_backend', 'update_channel', 'disable_version_checks', 'disable_auto_updates') { $out[$key] = $New[$key] }
    $attrs = [ordered]@{}
    if ($out.Contains('custom_attributes') -and $out['custom_attributes'] -is [System.Collections.IDictionary]) {
        foreach ($k in $out['custom_attributes'].Keys) { $attrs[$k] = $out['custom_attributes'][$k] }
    }
    $attrs['gitai_env'] = $New['custom_attributes']['gitai_env']
    $out['custom_attributes'] = $attrs
    if ($null -ne $current -and (Get-JsonText $current) -eq (Get-JsonText $out)) { return 'unchanged' }
    Write-JsonFile $Path $out
    return 'changed'
}

# Merges the rendered managed settings: other keys stay, our env keys and otelHeadersHelper are replaced, content flags 0.
function Merge-ManagedSettings([string]$Path, $New) {
    $current = Read-JsonFile $Path
    $out = [ordered]@{}
    if ($null -ne $current) { foreach ($k in $current.Keys) { $out[$k] = $current[$k] } }
    $envMap = [ordered]@{}
    if ($out.Contains('env') -and $out['env'] -is [System.Collections.IDictionary]) {
        foreach ($k in $out['env'].Keys) { $envMap[$k] = $out['env'][$k] }
    }
    if (-not $New['env'].Contains('OTEL_EXPORTER_OTLP_HEADERS')) { $envMap.Remove('OTEL_EXPORTER_OTLP_HEADERS') }
    foreach ($k in $New['env'].Keys) { $envMap[$k] = $New['env'][$k] }
    foreach ($flag in $ContentFlags) { $envMap[$flag] = '0' }
    $out['env'] = $envMap
    if ($New.Contains('otelHeadersHelper')) { $out['otelHeadersHelper'] = $New['otelHeadersHelper'] } else { $out.Remove('otelHeadersHelper') }
    if ($null -ne $current -and (Get-JsonText $current) -eq (Get-JsonText $out)) { return 'unchanged' }
    if ($null -ne $current) {
        Copy-Item -LiteralPath $Path -Destination "$Path.bak-$((Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssZ'))"
    }
    Write-JsonFile $Path $out
    return 'changed'
}

# ---- 1. arguments --------------------------------------------------------------------------------------------------
if (-not (Test-BaseUrl $BaseUrl)) { Exit-Rollout 2 'args' '-BaseUrl must be https://host[:port][/path] without a trailing slash' }
if ($Settings -notin @('pilot', 'helper')) { Exit-Rollout 2 'args' '-Settings must be pilot or helper' }
if ($EnvTag -notin @('laptop', 'wsl', 'devcontainer', 'remote')) { Exit-Rollout 2 'args' '-EnvTag must be laptop, wsl, devcontainer or remote' }
if ($Settings -eq 'pilot') {
    if ([string]::IsNullOrEmpty($SharedToken)) { $SharedToken = [string]$env:GITAI_SHARED_TOKEN }
    elseif ($SharedToken) { Write-Log 'args' 'WARN' '-SharedToken puts the token in the process list; prefer the GITAI_SHARED_TOKEN environment variable' }
    if ($SharedToken.Length -gt 2048 -or $SharedToken -notmatch '^[A-Za-z0-9._~+/=-]+$') {
        Exit-Rollout 2 'args' '-SharedToken is required with -Settings pilot (letters, digits and ._~+/=- only)'
    }
} else {
    if ($HelperUrl.Length -gt 500 -or $HelperUrl -notmatch '^https://[A-Za-z0-9._~:/?=%+@-]+$') { Exit-Rollout 2 'args' '-HelperUrl (https) is required with -Settings helper' }
    if ($HelperSha256 -notmatch '^[A-Fa-f0-9]{64}$') { Exit-Rollout 2 'args' '-HelperSha256 (64 hex characters) is required with -Settings helper' }
    $HelperSha256 = $HelperSha256.ToLowerInvariant()
}
if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Exit-Rollout 4 'args' 'run as SYSTEM or an administrator (from Intune)'
}
$user = Get-LoggedOnUser
if ($null -eq $user) { Exit-Rollout 4 'logged-on-user' 'no user is logged on; Intune should retry later' }
$userProfile = $user.Profile
$gitAiExe = Join-Path $userProfile '.git-ai\bin\git-ai.exe'
Write-Log 'args' 'ok' "user=$($user.Name) env=$EnvTag settings=$Settings dry_run=$($DryRun.IsPresent)"

# ---- 2. the server must offer the tag this kit pins --------------------------------------------------------------------
try {
    $offered = (Invoke-RestMethod -UseBasicParsing -Uri "$BaseUrl/worker/releases" -TimeoutSec 30).channels.latest.version
} catch {
    Exit-Rollout 3 'pinned-tag' "cannot read $BaseUrl/worker/releases"
}
if ($offered -ne $PinTag) { Exit-Rollout 3 'pinned-tag' "server offers $offered but this kit pins $PinTag; use the kit from the matching release" }
Write-Log 'pinned-tag' 'ok' $offered

# ---- 3. config.json (before the install) ----------------------------------------------------------------------------------
$configPath = Join-Path $userProfile '.git-ai\config.json'
if ($DryRun) {
    Write-Log 'config' 'ok' "dry-run: would merge $configPath"
} else {
    try {
        $newConfig = Expand-Template $ConfigTemplate @{ API_BASE_URL = $BaseUrl; GITAI_ENV = $EnvTag }
        $result = Merge-Config $configPath $newConfig
        & icacls.exe $configPath /grant "$($user.Name):(M)" | Out-Null
    } catch {
        Exit-Rollout 4 'config' "cannot write ${configPath}: $($_.Exception.Message)"
    }
    Write-Log 'config' 'ok' $result
}

# ---- 4. the pinned git-ai (upstream install.ps1 from our server, checksum checked in the user's session) -------------------
$versionCheck = "& '$gitAiExe' --version"
$haveVersion = $false
if (Test-Path -LiteralPath $gitAiExe) {
    $probe = Invoke-AsUser $user.Name "`$v = ($versionCheck) | Select-Object -First 1; if (`$v -ne '$($PinTag.TrimStart('v'))') { throw 'other version' }" 120
    $haveVersion = ($probe -eq 0)
}
if ($haveVersion) {
    Write-Log 'install' 'ok' "git-ai $($PinTag.TrimStart('v')) already installed"
} elseif ($DryRun) {
    Write-Log 'install' 'ok' "dry-run: would install git-ai $PinTag"
} else {
    $installText = @"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
`$tmp = Join-Path `$env:TEMP 'gitai-install.ps1'
Invoke-WebRequest -UseBasicParsing -Uri '$BaseUrl/worker/releases/latest/download/install.ps1' -OutFile `$tmp
if ((Get-FileHash -Algorithm SHA256 -LiteralPath `$tmp).Hash.ToLowerInvariant() -ne '$InstallPs1Sha256') { Remove-Item `$tmp -Force; throw 'install.ps1 checksum differs from the pinned $PinTag script' }
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File `$tmp
if (`$LASTEXITCODE -ne 0) { throw "install.ps1 failed with exit code `$LASTEXITCODE" }
Remove-Item `$tmp -Force
"@
    $code = Invoke-AsUser $user.Name $installText
    if ($code -ne 0) { Exit-Rollout 4 'install' "install.ps1 did not complete (exit $code); a checksum difference is reported above" }
    Write-Log 'install' 'ok' "installed git-ai $PinTag"
}

# ---- 5. hooks ------------------------------------------------------------------------------------------------------------
if ($DryRun) {
    Write-Log 'hooks' 'ok' 'dry-run: would run git-ai install'
} else {
    $code = Invoke-AsUser $user.Name "& '$gitAiExe' install | Out-Null; if (`$LASTEXITCODE -ne 0) { throw 'git-ai install failed' }" 300
    if ($code -ne 0) { Exit-Rollout 4 'hooks' 'git-ai install failed' }
    Write-Log 'hooks' 'ok' 'git-ai install'
}

# ---- 6. background service at logon: upstream's scheduled task ------------------------------------------------------------
$launcher = Join-Path $userProfile '.git-ai\login\start-bg.ps1'
$registered = $null -ne (Get-ScheduledTask -TaskPath '\GitAI\' -TaskName 'Start bg at logon' -ErrorAction SilentlyContinue) -and
    (Test-Path -LiteralPath $launcher) -and ((Get-Content -LiteralPath $launcher -Raw) -like "*$BaseUrl*")
if ($DryRun) {
    Write-Log 'login-start' 'ok' 'dry-run: would register the logon task'
} elseif ($registered) {
    Write-Log 'login-start' 'ok' 'logon task already registered'
} else {
    $loginText = @"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
`$tmp = Join-Path `$env:TEMP 'gitai-login-start.ps1'
Invoke-WebRequest -UseBasicParsing -Uri '$ReleaseBaseUrl/$PinTag/$LoginStartName' -OutFile `$tmp
if ((Get-FileHash -Algorithm SHA256 -LiteralPath `$tmp).Hash.ToLowerInvariant() -ne '$LoginStartSha256') { Remove-Item `$tmp -Force; throw 'login-start checksum differs from the pinned file' }
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File `$tmp install --env 'GIT_AI_API_BASE_URL=$BaseUrl'
if (`$LASTEXITCODE -ne 0) { throw "login-start failed with exit code `$LASTEXITCODE" }
Remove-Item `$tmp -Force
"@
    $code = Invoke-AsUser $user.Name $loginText
    if ($code -ne 0) { Exit-Rollout 4 'login-start' "login-start script did not complete (exit $code)" }
    Write-Log 'login-start' 'ok' 'registered the logon task'
}

# ---- 7. the OTel helper (helper variant) ------------------------------------------------------------------------------------
if ($Settings -eq 'helper') {
    if ($DryRun) {
        Write-Log 'helper' 'ok' "dry-run: would install $HelperPath"
    } elseif ((Test-Path -LiteralPath $HelperPath) -and ((Get-Sha256 $HelperPath) -eq $HelperSha256)) {
        Write-Log 'helper' 'ok' 'unchanged'
    } else {
        $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("gitai-helper-" + [guid]::NewGuid().ToString('N') + '.exe')
        try {
            Invoke-WebRequest -UseBasicParsing -Uri $HelperUrl -OutFile $tmp -TimeoutSec 180
        } catch {
            Exit-Rollout 3 'helper' "cannot download the helper from $HelperUrl"
        }
        if ((Get-Sha256 $tmp) -ne $HelperSha256) {
            Remove-Item -LiteralPath $tmp -Force
            Exit-Rollout 3 'helper' 'the helper checksum differs from -HelperSha256'
        }
        if (-not (Test-Path -LiteralPath $HelperDir)) { New-Item -ItemType Directory -Path $HelperDir -Force | Out-Null }
        Move-Item -LiteralPath $tmp -Destination $HelperPath -Force
        Write-Log 'helper' 'ok' 'changed'
    }
}

# ---- 8. Claude Code managed settings ------------------------------------------------------------------------------------------
if ($DryRun) {
    Write-Log 'managed-settings' 'ok' "dry-run: would merge $ManagedSettingsPath"
} else {
    try {
        if ($Settings -eq 'pilot') {
            $newSettings = Expand-Template $SettingsPilotTemplate @{ API_BASE_URL = $BaseUrl; OTEL_SHARED_TOKEN = $SharedToken }
        } else {
            $newSettings = Expand-Template $SettingsHelperTemplate @{ API_BASE_URL = $BaseUrl; OTEL_HELPER_COMMAND = $HelperCommand }
        }
        $result = Merge-ManagedSettings $ManagedSettingsPath $newSettings
    } catch {
        Exit-Rollout 4 'managed-settings' "cannot write ${ManagedSettingsPath}: $($_.Exception.Message)"
    }
    Write-Log 'managed-settings' 'ok' $result
}

Write-Log 'complete' 'ok' "next: the developer runs 'git-ai login' and 'gitai-otel-helper login'"
exit 0
