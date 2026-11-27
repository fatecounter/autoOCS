<#
  Imports the user's own copy of the OCS: The Third Winter VASSAL module into
  the folder the web app expects (OCS_The_Third_Winter_1_15).

  The repository does not ship any official artwork. You must own the game.

  Examples:
    powershell -ExecutionPolicy Bypass -File tools/setup-assets.ps1
    powershell -ExecutionPolicy Bypass -File tools/setup-assets.ps1 -Source "D:\games\TTW\OCS_The_Third_Winter_1_15.zip"
    powershell -ExecutionPolicy Bypass -File tools/setup-assets.ps1 -Source "D:\games\TTW\OCS_The_Third_Winter_1_15"
#>
param(
  [string]$Source = "",
  [switch]$Force
)

$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
$dest = Join-Path $root "OCS_The_Third_Winter_1_15"
$images = Join-Path $dest "images"

if (-not $Source) {
  $candidate = Join-Path $root "OCS_The_Third_Winter_1_15.zip"
  if (Test-Path $candidate) { $Source = $candidate }
}

if (-not $Source) {
  Write-Host "No module provided."
  Write-Host ""
  Write-Host "Usage:"
  Write-Host "  tools\setup-assets.ps1 -Source <module.zip | module.vmod | extracted folder>"
  Write-Host ""
  Write-Host "You need your own copy of the VASSAL module for OCS: The Third Winter."
  exit 1
}

if (-not (Test-Path -LiteralPath $Source)) {
  Write-Host "Not found: $Source"
  exit 1
}

if ((Test-Path $images) -and -not $Force) {
  $existing = (Get-ChildItem $images -File -ErrorAction SilentlyContinue | Measure-Object).Count
  if ($existing -gt 1000) {
    Write-Host "Assets already installed: $images ($existing files)"
    Write-Host "Use -Force to reinstall."
    exit 0
  }
}

$item = Get-Item -LiteralPath $Source
if ($item.PSIsContainer) {
  $inner = Join-Path $Source "OCS_The_Third_Winter_1_15"
  if (Test-Path $inner) { $Source = $inner }
}

New-Item -ItemType Directory -Force -Path $dest | Out-Null

if ((Get-Item -LiteralPath $Source).PSIsContainer) {
  Write-Host "Copying $Source -> $dest ..."
  Copy-Item -Path (Join-Path $Source "*") -Destination $dest -Recurse -Force
} else {
  Write-Host "Extracting $Source -> $dest ..."
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $zip = [System.IO.Compression.ZipFile]::OpenRead((Resolve-Path -LiteralPath $Source).Path)
  try {
    $destFull = [System.IO.Path]::GetFullPath($dest)
    foreach ($entry in $zip.Entries) {
      if (-not $entry.Name) { continue }
      $target = [System.IO.Path]::GetFullPath((Join-Path $destFull $entry.FullName))
      if (-not $target.StartsWith($destFull, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "Unsafe path in archive: $($entry.FullName)"
      }
      $parent = Split-Path -Parent $target
      if (-not (Test-Path -LiteralPath $parent)) {
        New-Item -ItemType Directory -Force -Path $parent | Out-Null
      }
      [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $target, $true)
    }
  } finally {
    $zip.Dispose()
  }
}

$count = 0
if (Test-Path $images) {
  $count = (Get-ChildItem $images -File -Recurse | Measure-Object).Count
}

if ($count -lt 1000) {
  Write-Host ""
  Write-Host "WARNING: only $count files found under $images"
  Write-Host "Make sure you pointed at the VASSAL module for The Third Winter"
  Write-Host "(the archive should contain an 'images' folder)."
  exit 1
}

Write-Host ""
Write-Host "Done. Imported $count art files."
Write-Host "Now run 启动游戏.bat (or npm run engine-server) and reload the page."
