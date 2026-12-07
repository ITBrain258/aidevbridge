<#
.SYNOPSIS
Renders the graphics of the Play Store listing from fastlane/store-graphics.

.DESCRIPTION
Writes, for every language under fastlane/metadata/android,
  images/icon.png            512 x 512, from play-icon.svg
  images/featureGraphic.png  1024 x 500, from feature-graphic.html
Rendered with Microsoft Edge in headless mode, which every Windows 10 and 11
has. The screenshots (images/phoneScreenshots) are not made here but on a
device or in the emulator; the provisional ones come from
scripts/readme-images/render.mjs (docs/android-veroeffentlichung.md).

.EXAMPLE
pwsh -File scripts/android-store-graphics.ps1
#>
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$source = Join-Path $root 'fastlane\store-graphics'
$edge = @(
  "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe",
  "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe"
) | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $edge) { throw 'Microsoft Edge fehlt.' }

$work = Join-Path ([System.IO.Path]::GetTempPath()) "aidevbridge-store-graphics-$PID"
New-Item -ItemType Directory -Force $work | Out-Null
try {
  # The SVG goes into a page without margins, so that Edge renders it at
  # exactly 512 pixels.
  $svg = Get-Content -Raw (Join-Path $source 'play-icon.svg')
  $iconPage = Join-Path $work 'icon.html'
  Set-Content -Encoding utf8 $iconPage "<!doctype html><html><head><style>html,body{margin:0;width:512px;height:512px;overflow:hidden}svg{display:block;width:512px;height:512px}</style></head><body>$svg</body></html>"

  function Render([string]$page, [int]$width, [int]$height, [string]$target) {
    $uri = ([System.Uri](Resolve-Path $page).Path).AbsoluteUri
    $profile = Join-Path $work "profile-$width"
    & $edge --headless=new --disable-gpu --hide-scrollbars --force-device-scale-factor=1 `
      "--user-data-dir=$profile" "--window-size=$width,$height" "--screenshot=$target" $uri 2>$null | Out-Null
    for ($i = 0; $i -lt 50 -and -not (Test-Path $target); $i++) { Start-Sleep -Milliseconds 200 }
    if (-not (Test-Path $target)) { throw "Edge hat $target nicht geschrieben." }
  }

  $icon = Join-Path $work 'icon.png'
  $feature = Join-Path $work 'featureGraphic.png'
  Render $iconPage 512 512 $icon
  Render (Join-Path $source 'feature-graphic.html') 1024 500 $feature

  foreach ($locale in Get-ChildItem -Directory (Join-Path $root 'fastlane\metadata\android')) {
    $images = Join-Path $locale.FullName 'images'
    New-Item -ItemType Directory -Force $images | Out-Null
    Copy-Item $icon (Join-Path $images 'icon.png') -Force
    Copy-Item $feature (Join-Path $images 'featureGraphic.png') -Force
    Write-Host "$($locale.Name): icon.png, featureGraphic.png"
  }
} finally {
  Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
}
