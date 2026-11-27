$ErrorActionPreference = "SilentlyContinue"

$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$port = 8766
$url = "http://127.0.0.1:$port/web/index.html"
$health = "http://127.0.0.1:$port/api/main/health"

$listening = $false
try {
  $listening = [bool](Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction Stop)
} catch {
  $listening = $false
}

if (-not $listening) {
  Start-Process -FilePath "node" `
    -ArgumentList "--experimental-strip-types", "tools/engine-server.ts" `
    -WorkingDirectory $root -WindowStyle Hidden `
    -RedirectStandardOutput (Join-Path $root "engine-server.out.log") `
    -RedirectStandardError (Join-Path $root "engine-server.err.log")
}

$ready = $false
$deadline = (Get-Date).AddSeconds(120)
while ((Get-Date) -lt $deadline) {
  try {
    $response = Invoke-WebRequest -UseBasicParsing -Uri $health -TimeoutSec 2
    if ($response.StatusCode -eq 200) {
      $ready = $true
      break
    }
  } catch {
    Start-Sleep -Milliseconds 500
  }
}

if (-not $ready) {
  Write-Host ""
  Write-Host "The rules engine did not start within 120 seconds."
  Write-Host "Run this from the project folder to see the error:"
  Write-Host "    npm run engine-server"
  Write-Host ""
  Read-Host "Press Enter to close"
  exit 1
}

Start-Process $url
