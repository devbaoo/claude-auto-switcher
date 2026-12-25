# Claude Auto Switcher for Antigravity — 1-line Installer & Updater (Windows PowerShell)
# Usage: irm https://devbaoo.github.io/claude-auto-switcher/install.ps1 | iex
$ErrorActionPreference = 'Stop'

$repo = 'devbaoo/claude-auto-switcher'
Write-Host "Fetching latest release for $repo..." -ForegroundColor Cyan

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  throw "Node.js 20+ is required on PATH. Install from https://nodejs.org and try again."
}

$headers = @{
  'Accept'     = 'application/vnd.github+json'
  'User-Agent' = 'claude-auto-switcher-installer'
}
$release = Invoke-RestMethod -Uri "https://api.github.com/repos/$repo/releases/latest" -Headers $headers
$tag = $release.tag_name
$asset = $release.assets | Where-Object { $_.name -like 'claude-auto-switcher-*.zip' } | Select-Object -First 1
if (-not $asset) {
  throw "Could not find a release zip asset in $tag."
}

$tmpRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("cas-install-" + [System.Guid]::NewGuid().ToString('N'))
$zipPath = Join-Path $tmpRoot $asset.name
$extractDir = Join-Path $tmpRoot 'pkg'

try {
  New-Item -ItemType Directory -Path $extractDir -Force | Out-Null
  Write-Host "Downloading $($asset.name) ($tag)..." -ForegroundColor Cyan
  Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $zipPath -Headers $headers -UseBasicParsing
  Expand-Archive -Path $zipPath -DestinationPath $extractDir -Force

  $installer = Join-Path $extractDir 'scripts\install-plugin.mjs'
  if (-not (Test-Path $installer)) {
    throw "Release archive is missing scripts/install-plugin.mjs."
  }

  & node $installer --copy
  if ($LASTEXITCODE -ne 0) {
    throw "Installer exited with code $LASTEXITCODE."
  }

  Write-Host "`nClaude Auto Switcher $tag is installed!" -ForegroundColor Green
  Write-Host "First-time install: reload Antigravity once. Updates reload the Sidecar automatically." -ForegroundColor DarkGray
} finally {
  if (Test-Path $tmpRoot) {
    Remove-Item -Path $tmpRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
}
