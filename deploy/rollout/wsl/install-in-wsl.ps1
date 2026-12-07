<#
.SYNOPSIS
  Runs the Linux installer inside every WSL distribution of the current Windows user (T45).

.DESCRIPTION
  Run from the developer's own Windows session (not SYSTEM: WSL distributions belong to a user). For each distribution
  in "wsl.exe -l -q" (docker-desktop* skipped) it copies ..\linux\install-gitai.sh into the distribution and runs it
  with --env-tag wsl (staged in a mktemp file, never a fixed /tmp path). With passwordless sudo the script runs as root for the distribution's default user, so the
  managed settings at /etc/claude-code/managed-settings.json are written too; without it the per-user steps run and the
  script prints the sudo command for the developer to run. Credentials are per distribution: the developer signs in
  inside each one (git-ai login, gitai-otel-helper login).
  Exit codes: 0 success, 2 bad arguments, 4 a distribution failed. Not tested on Windows by the author.
#>
[CmdletBinding()]
param(
    [string]$BaseUrl = '',
    [string]$Settings = 'helper',
    [string]$SharedToken = '',
    [string]$HelperUrl = '',
    [string]$HelperSha256 = '',
    [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Exit-Wsl([int]$Code, [string]$Detail) {
    Write-Output "[gitai-rollout] wsl: fail $Detail"
    exit $Code
}

if ($BaseUrl -notmatch '^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?(/[A-Za-z0-9._~-]+)*$') { Exit-Wsl 2 '-BaseUrl must be https://host[:port][/path] without a trailing slash' }
if ($Settings -notin @('pilot', 'helper')) { Exit-Wsl 2 '-Settings must be pilot or helper' }
if ([string]::IsNullOrEmpty($SharedToken)) { $SharedToken = [string]$env:GITAI_SHARED_TOKEN }
if ($Settings -eq 'pilot' -and $SharedToken -notmatch '^[A-Za-z0-9._~+/=-]{1,2048}$') { Exit-Wsl 2 '-SharedToken is required with -Settings pilot' }
if ($Settings -eq 'helper' -and ($HelperUrl -notmatch '^https://[A-Za-z0-9._~:/?=%+@-]+$' -or $HelperSha256 -notmatch '^[A-Fa-f0-9]{64}$')) {
    Exit-Wsl 2 '-HelperUrl and -HelperSha256 are required with -Settings helper'
}
$script = Join-Path (Split-Path -Parent $PSScriptRoot) 'linux\install-gitai.sh'
if (-not (Test-Path -LiteralPath $script)) { Exit-Wsl 2 "cannot find $script" }
if (-not (Get-Command wsl.exe -ErrorAction SilentlyContinue)) { Exit-Wsl 4 'wsl.exe is not available on this machine' }

# wsl.exe -l writes UTF-16; read it as such, drop blanks and the Docker Desktop helper distributions.
$previousEncoding = [Console]::OutputEncoding
[Console]::OutputEncoding = [System.Text.Encoding]::Unicode
try {
    $distros = @(& wsl.exe -l -q | ForEach-Object { $_.Trim() } | Where-Object { $_ -and $_ -notlike 'docker-desktop*' })
} finally {
    [Console]::OutputEncoding = $previousEncoding
}
if ($distros.Count -eq 0) {
    Write-Output '[gitai-rollout] wsl: ok no WSL distributions found, nothing to do'
    exit 0
}

# The Linux script must have LF line endings inside the distribution.
$content = (Get-Content -LiteralPath $script -Raw) -replace "`r`n", "`n"
$failed = 0
foreach ($distro in $distros) {
    $defaultUser = ([string](& wsl.exe -d $distro -- whoami)).Trim()
    if ($defaultUser -notmatch '^[a-z_][a-z0-9_-]{0,31}$' -or $defaultUser -eq 'root') {
        Write-Output "[gitai-rollout] wsl-${distro}: WARN the default user is '$defaultUser'; set a normal default user and run again"
        continue
    }
    # An unpredictable file made by mktemp (mode 0600, owned by the default user), checked before it is run; CR characters
    # that PowerShell adds to piped text are removed inside the distribution.
    $remote = ([string]($content | & wsl.exe -d $distro -u $defaultUser -- bash -c 'f=$(mktemp /tmp/gitai-install.XXXXXXXX) && tr -d "\r" > "$f" && printf %s "$f"')).Trim()
    $owner = ([string](& wsl.exe -d $distro -u $defaultUser -- stat -c '%U %a' $remote)).Trim()
    if ($remote -notmatch '^/tmp/gitai-install\.[A-Za-z0-9]{8}$' -or $owner -ne "$defaultUser 600") {
        Write-Output "[gitai-rollout] wsl-${distro}: fail could not stage the installer safely ($remote, $owner)"
        $failed++
        continue
    }
    $flags = "--base-url '$BaseUrl' --settings '$Settings' --env-tag wsl"
    if ($Settings -eq 'helper') { $flags += " --helper-url '$HelperUrl' --helper-sha256 '$HelperSha256'" }
    if ($DryRun) { $flags += ' --dry-run' }
    # The shared token travels in the environment (WSLENV), never in a command line.
    $env:GITAI_SHARED_TOKEN = $SharedToken
    $env:WSLENV = 'GITAI_SHARED_TOKEN/u'
    try {
        & wsl.exe -d $distro -u $defaultUser -- sudo -n true 2>$null
        if ($LASTEXITCODE -eq 0) {
            & wsl.exe -d $distro -u $defaultUser -- bash -lc "sudo -n --preserve-env=GITAI_SHARED_TOKEN bash $remote $flags --user $defaultUser"
        } else {
            & wsl.exe -d $distro -u $defaultUser -- bash -lc "bash $remote $flags"
            Write-Output "[gitai-rollout] wsl-${distro}: WARN no passwordless sudo: inside the distribution run  sudo bash $remote $flags --user $defaultUser  (with GITAI_SHARED_TOKEN set for the pilot variant)"
        }
        $installerExit = $LASTEXITCODE
    } finally {
        Remove-Item Env:\GITAI_SHARED_TOKEN -ErrorAction SilentlyContinue
        Remove-Item Env:\WSLENV -ErrorAction SilentlyContinue
    }
    if ($installerExit -eq 0 -or $DryRun) { & wsl.exe -d $distro -u $defaultUser -- rm -f $remote }
    $LASTEXITCODE = $installerExit
    if ($LASTEXITCODE -ne 0) {
        Write-Output "[gitai-rollout] wsl-${distro}: fail the installer exited $LASTEXITCODE"
        $failed++
    } else {
        Write-Output "[gitai-rollout] wsl-${distro}: ok installed; sign in inside the distribution: git-ai login && gitai-otel-helper login"
    }
}
if ($failed -gt 0) { exit 4 }
exit 0
