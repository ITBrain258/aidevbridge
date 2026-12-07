<#
.SYNOPSIS
Stores the Android signing key and, optionally, the access to Google Play as
secrets in the GitHub environment "android-release".

.DESCRIPTION
The workflow .github/workflows/android.yml signs a release only in the job
"sign" and uploads it to Google Play only in the job "play"; both read their
secrets from the environment "android-release", and no other job does
(docs/specs/2026-10-27-android-design.md §6). This script creates the
environment if it is missing, allows it for tags v* only, and sets

  ANDROID_KEYSTORE_BASE64, ANDROID_KEYSTORE_PASSWORD, ANDROID_KEY_ALIAS,
  ANDROID_KEY_PASSWORD   from <SigningDir>\keystore.properties and the .jks
  PLAY_SERVICE_ACCOUNT_JSON   only with -PlayServiceAccountJson

The rule "tags v* only" is the actual protection: without it, any workflow on
any branch of the repository could name the environment and read the key.
With -RequireApproval, every run that uses the environment also waits for
your approval in GitHub Actions (twice per release: signing and the upload to
Play).

No value appears on the command line of a process: each secret goes to
`gh secret set` through standard input.

Requires the GitHub CLI, signed in with write access to the repository
(`gh auth login`).

.EXAMPLE
pwsh -File scripts/android-github-secrets.ps1

.EXAMPLE
pwsh -File scripts/android-github-secrets.ps1 -RequireApproval

.EXAMPLE
pwsh -File scripts/android-github-secrets.ps1 -SkipKeystore -PlayServiceAccountJson "$HOME\Downloads\aidevbridge-play.json"
#>
param(
  [string]$SigningDir = (Join-Path $HOME 'aidevbridge-android-signing'),
  [string]$PlayServiceAccountJson = '',
  [string]$Repo = 'ITBrain258/aidevbridge',
  [switch]$SkipKeystore,
  [switch]$RequireApproval
)

$ErrorActionPreference = 'Stop'
$Environment = 'android-release'

function Invoke-Gh {
  & gh @args
  if ($LASTEXITCODE -ne 0) { throw "gh $($args -join ' ') ist gescheitert (Exit $LASTEXITCODE)" }
}

if (-not (Get-Command gh -ErrorAction SilentlyContinue)) {
  throw 'GitHub CLI (gh) fehlt: https://cli.github.com, danach "gh auth login".'
}
& gh auth status *> $null
if ($LASTEXITCODE -ne 0) { throw 'gh ist nicht angemeldet: "gh auth login" ausfuehren.' }

function Set-Secret([string]$Name, [string]$Value) {
  $Value | & gh secret set $Name --env $Environment --repo $Repo
  if ($LASTEXITCODE -ne 0) { throw "$Name liess sich nicht setzen." }
}

# The escapes of a .properties file, as Gradle reads it in a local build
# (java.util.Properties): \\ \: \= \t \n \uXXXX and so on.
function ConvertFrom-PropertiesValue([string]$Value) {
  [regex]::Replace($Value, '\\(u[0-9a-fA-F]{4}|.)', {
      param($m)
      $c = $m.Groups[1].Value
      if ($c.Length -eq 5) { return [string][char][Convert]::ToInt32($c.Substring(1), 16) }
      switch -CaseSensitive ($c) { 't' { "`t" } 'n' { "`n" } 'r' { "`r" } 'f' { "`f" } default { $c } }
    })
}

# Creates the environment (or keeps an existing one) and allows it for tags v*
# only; with -RequireApproval every run waits for you.
$settings = @{ deployment_branch_policy = @{ protected_branches = $false; custom_branch_policies = $true } }
if ($RequireApproval) {
  $me = (& gh api user --jq .id)
  if ($LASTEXITCODE -ne 0) { throw 'Die eigene GitHub-Kennung liess sich nicht lesen.' }
  $settings.reviewers = @(@{ type = 'User'; id = [long]$me })
}
$settings | ConvertTo-Json -Depth 4 | & gh api --method PUT "repos/$Repo/environments/$Environment" --input - --silent
if ($LASTEXITCODE -ne 0) { throw "Das Environment $Environment liess sich nicht einrichten." }
$policies = (& gh api "repos/$Repo/environments/$Environment/deployment-branch-policies") | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw 'Die Regeln des Environments liessen sich nicht lesen.' }
if (-not ($policies.branch_policies | Where-Object { $_.type -eq 'tag' -and $_.name -eq 'v*' })) {
  Invoke-Gh api --method POST "repos/$Repo/environments/$Environment/deployment-branch-policies" -f 'name=v*' -f 'type=tag' --silent
}
Write-Host "Environment $Environment in $Repo ist da und nur fuer Tags v* freigegeben$(if ($RequireApproval) { ', mit deiner Freigabe' })."

if (-not $SkipKeystore) {
  $propsFile = Join-Path $SigningDir 'keystore.properties'
  if (-not (Test-Path $propsFile)) { throw "$propsFile fehlt." }
  $props = @{}
  foreach ($line in Get-Content $propsFile) {
    if ($line -match '^\s*([^#=\s]+)\s*=\s*(.*?)\s*$') { $props[$Matches[1]] = ConvertFrom-PropertiesValue $Matches[2] }
  }
  foreach ($key in 'storeFile', 'storePassword', 'keyAlias', 'keyPassword') {
    if (-not $props[$key]) { throw "$propsFile nennt $key nicht." }
  }
  $store = $props['storeFile']
  if (-not [System.IO.Path]::IsPathRooted($store)) { $store = Join-Path $SigningDir $store }
  if (-not (Test-Path $store)) { throw "Der Schluessel $store fehlt." }

  # One at a time through standard input: a dotenv file would interpret `$`,
  # `#` and quotes in a password.
  Set-Secret ANDROID_KEYSTORE_BASE64 ([Convert]::ToBase64String([System.IO.File]::ReadAllBytes($store)))
  Set-Secret ANDROID_KEYSTORE_PASSWORD $props['storePassword']
  Set-Secret ANDROID_KEY_ALIAS $props['keyAlias']
  Set-Secret ANDROID_KEY_PASSWORD $props['keyPassword']
  Write-Host 'Signaturschluessel hinterlegt.'
}

if ($PlayServiceAccountJson) {
  if (-not (Test-Path $PlayServiceAccountJson)) { throw "$PlayServiceAccountJson fehlt." }
  $json = Get-Content -Raw $PlayServiceAccountJson
  $null = $json | ConvertFrom-Json
  Set-Secret PLAY_SERVICE_ACCOUNT_JSON $json
  Write-Host 'Zugang zu Google Play hinterlegt.'
}

Invoke-Gh secret list --env $Environment --repo $Repo
