<#
.SYNOPSIS
  Per-user check of a git-ai Teams machine on Windows (T45); mirrors verify.sh.

.DESCRIPTION
  One line per check: PASS, FAIL or WARN, then the check name and a detail. Exit 0 only if nothing FAILed.
  Reads the server from the managed settings (then ~/.git-ai/config.json) unless -BaseUrl is given. Never prints tokens.
  -E2e adds an end-to-end check, off by default because it creates one synthetic note on the server (a commit in a temporary
  repository with remote https://github.com/gitai-verify/verify-<pid>.git and author gitai-verify); no known repository counts it.
  Not tested on Windows by the author: see deploy/rollout/README.md.
#>
[CmdletBinding()]
param(
    [string]$BaseUrl = '',
    [switch]$E2e
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$script:Failed = $false
function Write-Check([string]$State, [string]$Name, [string]$Detail = '') {
    Write-Output "$State $Name $Detail"
    if ($State -eq 'FAIL') { $script:Failed = $true }
}

function Read-Json([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) { return $null }
    try { return Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json } catch { return $null }
}

function Get-Prop($Object, [string[]]$Path) {
    $current = $Object
    foreach ($name in $Path) {
        if ($null -eq $current -or $null -eq $current.PSObject.Properties[$name]) { return $null }
        $current = $current.PSObject.Properties[$name].Value
    }
    return $current
}

$gitAiHome = Join-Path $HOME '.git-ai'
$gitAiExe = Join-Path $gitAiHome 'bin\git-ai.exe'
$configPath = Join-Path $gitAiHome 'config.json'
$credentialsPath = Join-Path $gitAiHome 'internal\credentials'
$programFiles = if ($env:ProgramW6432) { $env:ProgramW6432 } else { $env:ProgramFiles }
$managedPath = Join-Path $programFiles 'ClaudeCode\managed-settings.json'
$flagNames = @('OTEL_LOG_USER_PROMPTS', 'OTEL_LOG_ASSISTANT_RESPONSES', 'OTEL_LOG_RAW_API_BODIES', 'OTEL_LOG_TOOL_CONTENT')

$managed = Read-Json $managedPath
$config = Read-Json $configPath

# The expected server: -BaseUrl, else the managed settings endpoint (so a wrong config.json is caught), else config.json.
if ([string]::IsNullOrEmpty($BaseUrl) -and $null -ne $managed) {
    $endpoint = Get-Prop $managed @('env', 'OTEL_EXPORTER_OTLP_ENDPOINT')
    if ($endpoint) { $BaseUrl = ([string]$endpoint) -replace '/v1/otlp$', '' }
}

# 1. config.json
if ($null -ne $config) {
    $configUrl = [string](Get-Prop $config @('api_base_url'))
    if ([string]::IsNullOrEmpty($BaseUrl)) { $BaseUrl = $configUrl }
    if ($configUrl -and $configUrl -eq $BaseUrl) { Write-Check 'PASS' 'config-api-base-url' $configUrl }
    else { Write-Check 'FAIL' 'config-api-base-url' "config has '$configUrl', expected '$BaseUrl'" }
    if ((Get-Prop $config @('notes_backend', 'kind')) -eq 'http') { Write-Check 'PASS' 'config-notes-backend' 'http' }
    else { Write-Check 'FAIL' 'config-notes-backend' 'notes_backend.kind must be http, or notes never reach the server' }
    $envTag = Get-Prop $config @('custom_attributes', 'gitai_env')
    if ($envTag) { Write-Check 'PASS' 'config-env-tag' ([string]$envTag) }
    else { Write-Check 'FAIL' 'config-env-tag' 'custom_attributes.gitai_env is missing' }
    if ($null -ne $config.PSObject.Properties['api_key']) { Write-Check 'FAIL' 'config-no-api-key' 'an api_key is stored; shared keys must not be on developer machines' }
    else { Write-Check 'PASS' 'config-no-api-key' 'none' }
} else {
    Write-Check 'FAIL' 'config-api-base-url' "$configPath does not exist or is not valid JSON"
}

# 2. version equals the pinned tag the server offers
if (-not (Test-Path -LiteralPath $gitAiExe)) {
    Write-Check 'FAIL' 'git-ai-version' 'git-ai is not installed'
} else {
    $have = [string](& $gitAiExe --version 2>$null | Select-Object -First 1)
    $want = ''
    if ($BaseUrl) {
        try { $want = ([string](Invoke-RestMethod -UseBasicParsing -Uri "$BaseUrl/worker/releases" -TimeoutSec 20).channels.latest.version).TrimStart('v') } catch { $want = '' }
    }
    if (-not $want) { Write-Check 'WARN' 'git-ai-version' "installed $have; the server's pinned version could not be read" }
    elseif ($have -eq $want) { Write-Check 'PASS' 'git-ai-version' $have }
    elseif ([version]$have -gt [version]$want) { Write-Check 'WARN' 'git-ai-version' "installed $have is newer than the server's $want" }
    else { Write-Check 'FAIL' 'git-ai-version' "installed $have, the server pins $want" }
}

# 3. signed in
$signedIn = $false
if ((Test-Path -LiteralPath $gitAiExe) -and (Test-Path -LiteralPath $credentialsPath)) {
    & $gitAiExe whoami *> $null
    $signedIn = ($LASTEXITCODE -eq 0)
}
if ($signedIn) { Write-Check 'PASS' 'git-ai-login' 'signed in' } else { Write-Check 'FAIL' 'git-ai-login' 'not signed in: run git-ai login' }

# 4. background service registered (scheduled task \GitAI\Start bg at logon)
if ($null -ne (Get-ScheduledTask -TaskPath '\GitAI\' -TaskName 'Start bg at logon' -ErrorAction SilentlyContinue)) {
    Write-Check 'PASS' 'background-service' 'scheduled task \GitAI\Start bg at logon'
} else {
    Write-Check 'FAIL' 'background-service' 'the scheduled task \GitAI\Start bg at logon is not registered'
}

# 5. Claude Code managed settings
$helperCommand = $null
if ($null -ne $managed) {
    Write-Check 'PASS' 'managed-settings-file' $managedPath
    $badFlags = @($flagNames | Where-Object { $null -ne (Get-Prop $managed @('env', $_)) -and (Get-Prop $managed @('env', $_)) -ne '0' })
    if ($badFlags.Count -eq 0) { Write-Check 'PASS' 'managed-settings-content-flags' 'all off' }
    else { Write-Check 'FAIL' 'managed-settings-content-flags' ("content flag(s) not `"0`": " + ($badFlags -join ' ')) }
    $endpointNow = [string](Get-Prop $managed @('env', 'OTEL_EXPORTER_OTLP_ENDPOINT'))
    if ($BaseUrl -and $endpointNow -eq "$BaseUrl/v1/otlp") { Write-Check 'PASS' 'managed-settings-endpoint' $endpointNow }
    else { Write-Check 'FAIL' 'managed-settings-endpoint' "'$endpointNow', expected '$BaseUrl/v1/otlp'" }
    $helperCommand = Get-Prop $managed @('otelHeadersHelper')
} else {
    Write-Check 'FAIL' 'managed-settings-file' "$managedPath does not exist or is not valid JSON"
}

# 6. helper variant: the helper is installed and signed in
if ($helperCommand) {
    $helperExe = ([regex]::Match([string]$helperCommand, '^"([^"]+)"|^(\S+)')).Groups | Select-Object -Skip 1 | Where-Object { $_.Success } | Select-Object -First 1
    $helperPath = if ($helperExe) { $helperExe.Value } else { '' }
    $helperOk = $false
    if ($helperPath -and (Test-Path -LiteralPath $helperPath)) {
        & $helperPath status *> $null
        $helperOk = ($LASTEXITCODE -eq 0)
    }
    if ($helperOk) { Write-Check 'PASS' 'otel-helper' 'signed in' }
    else { Write-Check 'FAIL' 'otel-helper' "$helperPath status failed: install the helper and run gitai-otel-helper login" }
}

# 7. end to end: one commit in a temporary repository reaches the server as a note
if (-not $E2e) {
    Write-Check 'WARN' 'end-to-end' 'not run: add -E2e to commit once in a temporary repository and look for its note (creates one synthetic note)'
} elseif (-not (Test-Path -LiteralPath $gitAiExe) -or -not $BaseUrl -or -not $signedIn) {
    Write-Check 'FAIL' 'end-to-end' 'needs git-ai installed, a server URL and a sign-in'
} else {
    $token = [string](Get-Prop (Read-Json $credentialsPath) @('access_token'))
    $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('gitai-verify-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $tmp | Out-Null
    $sha = ''
    $previousPreference = $ErrorActionPreference
    $ErrorActionPreference = 'Continue' # git may print hints on stderr; they are not failures
    try {
        Push-Location $tmp
        & git init -q . 2>&1 | Out-Null
        & git remote add origin "https://github.com/gitai-verify/verify-$PID.git" 2>&1 | Out-Null
        Set-Content -LiteralPath (Join-Path $tmp 'file.txt') -Value "verify $PID"
        & git add file.txt 2>&1 | Out-Null
        & git -c user.name=gitai-verify -c user.email=gitai-verify@invalid -c commit.gpgsign=false commit -q -m 'gitai-verify: synthetic commit (safe to ignore)' 2>&1 | Out-Null
        $sha = [string](& git rev-parse HEAD)
        & $gitAiExe await --timeout 30 *> $null
    } catch {
        $sha = ''
    } finally {
        Pop-Location
        $ErrorActionPreference = $previousPreference
    }
    $found = $false
    if ($sha) {
        for ($i = 0; $i -lt 15 -and -not $found; $i++) {
            try {
                $reply = Invoke-RestMethod -UseBasicParsing -Uri "$BaseUrl/worker/notes/?commits=$sha" -Headers @{ Authorization = "Bearer $token" } -TimeoutSec 20
                if ($null -ne $reply.notes -and @($reply.notes.PSObject.Properties).Count -gt 0) { $found = $true }
            } catch {
                $found = $false
            }
            if (-not $found) { Start-Sleep -Seconds 2 }
        }
    }
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    if ($found) { Write-Check 'PASS' 'end-to-end' "commit $($sha.Substring(0, 12)) produced a note on the server" }
    else { Write-Check 'FAIL' 'end-to-end' 'no note for the test commit within 30 s (daemon not running, signed out, wrong server or blocked network)' }
}

if ($script:Failed) { exit 1 }
exit 0
