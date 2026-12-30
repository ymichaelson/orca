[CmdletBinding()]
param(
  [string]$Origin = $env:ORCA_INTERNAL_ORIGIN,
  [string]$ExePath = $env:ORCA_EXE,
  [switch]$WhatIf
)

$ErrorActionPreference = 'Stop'

if (-not $Origin) {
  throw 'Set ORCA_INTERNAL_ORIGIN, pass -Origin https://cloud.corp.example, or edit the default in launch-orca-internal.cmd.'
}

try {
  $uri = [System.Uri]$Origin
} catch {
  throw "Invalid origin '$Origin': expected an HTTPS origin."
}

if ($uri.Scheme -ne 'https' -or -not $uri.Host) {
  throw "Invalid origin '$Origin': expected an HTTPS origin."
}
if ($uri.UserInfo -or $uri.Query -or $uri.Fragment -or ($uri.AbsolutePath -ne '/' -and $uri.AbsolutePath -ne '')) {
  throw "Invalid origin '$Origin': do not include credentials, a path, query parameters, or a fragment."
}
if ($uri.IsDefaultPort) {
  $normalized = $uri.Scheme + '://' + $uri.Host
} else {
  $normalized = $uri.Scheme + '://' + $uri.Host + ':' + $uri.Port
}

$sha = [System.Security.Cryptography.SHA256]::Create()
$hashBytes = $sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($normalized))
$hash = -join ($hashBytes | ForEach-Object { $_.ToString('x2') })
$profileDir = Join-Path $env:LOCALAPPDATA (Join-Path 'OrcaInternal' $hash.Substring(0, 16))
New-Item -ItemType Directory -Force -Path $profileDir | Out-Null

$marker = Join-Path $profileDir '.internal-origin'
if (Test-Path -LiteralPath $marker) {
  $existing = (Get-Content -Raw -LiteralPath $marker).Trim()
  if ($existing -ne $normalized) {
    throw "Profile marker mismatch in ${profileDir}: expected $normalized, found $existing."
  }
} else {
  Set-Content -LiteralPath $marker -Value $normalized -NoNewline -Encoding ASCII
}

if (-not $ExePath) {
  $candidates = @(
    (Join-Path $env:LOCALAPPDATA 'Programs\Orca\Orca.exe'),
    (Join-Path $env:LOCALAPPDATA 'Programs\orca\Orca.exe'),
    (Join-Path $env:ProgramFiles 'Orca\Orca.exe')
  )
  foreach ($candidate in $candidates) {
    if (Test-Path -LiteralPath $candidate) {
      $ExePath = $candidate
      break
    }
  }
}
if (-not $ExePath -or -not (Test-Path -LiteralPath $ExePath)) {
  throw 'Orca.exe was not found. Pass -ExePath or set ORCA_EXE to the installed internal build.'
}

$env:ORCA_CLOUD_API_URL = $normalized
$env:ORCA_CLOUD_AUTH_URL = $normalized
$env:ORCA_ARTIFACTS_API_URL = $normalized
$env:ORCA_CONNECTOR_URL = $normalized
$env:ORCA_RELAY_URL = $normalized
$env:ORCA_PUSH_GATEWAY_URL = $normalized
$env:ORCA_SKILL_PACKAGE_DOWNLOAD_ORIGINS = $normalized

Write-Host "Starting Orca against $normalized"
Write-Host "Executable: $ExePath"
Write-Host "Profile:    $profileDir"

if ($WhatIf) {
  return
}

Start-Process -FilePath $ExePath -ArgumentList @("--user-data-dir=$profileDir")
