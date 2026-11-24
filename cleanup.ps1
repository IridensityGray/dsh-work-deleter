# Deletes one DSH working directory, its session directories, and its
# workspace.json registration. Usage: cleanup.ps1 -Target <absolute directory>
param(
  [Parameter(Mandatory = $true)]
  [string]$Target
)
$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'

function Test-Within ([string]$Child, [string]$Parent) {
  $c = [System.IO.Path]::GetFullPath($Child).TrimEnd('\')
  $p = [System.IO.Path]::GetFullPath($Parent).TrimEnd('\')
  return ($c -eq $p) -or $c.StartsWith($p + '\', [System.StringComparison]::OrdinalIgnoreCase)
}

# Resolve through symlinks so a junction cannot smuggle a protected path in.
$real = (Resolve-Path -LiteralPath $Target -ErrorAction SilentlyContinue).ProviderPath
if (-not $real) { exit 0 }
$full = [System.IO.Path]::GetFullPath($real)

# Refuse the disk root, the user profile, and the DSH home in any spelling.
if ($full.TrimEnd('\') -match '^[A-Za-z]:$') { Write-Error 'refused: drive root'; exit 2 }
$userProfile = $env:USERPROFILE
$dshHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $userProfile '.dsh' }
if ($userProfile -and ((Test-Within $full $userProfile) -or (Test-Within $userProfile $full))) {
  Write-Error 'refused: user profile'; exit 2
}
if ($dshHome -and ((Test-Within $full $dshHome) -or (Test-Within $dshHome $full))) {
  Write-Error 'refused: DSH home'; exit 2
}

for ($attempt = 1; $attempt -le 2; $attempt++) {
  if (-not (Test-Path -LiteralPath $full)) { exit 0 }
  Remove-Item -LiteralPath $full -Recurse -Force -ErrorAction SilentlyContinue
  if (-not (Test-Path -LiteralPath $full)) { exit 0 }
  # Clear read-only/hidden attributes that block a recursive delete.
  Get-ChildItem -LiteralPath $full -Recurse -Force -ErrorAction SilentlyContinue |
    ForEach-Object { $_.Attributes = 'Normal' }
  Remove-Item -LiteralPath $full -Recurse -Force -ErrorAction SilentlyContinue
}

if (Test-Path -LiteralPath $full) {
  Write-Error "still present: $full (a file in it is open in another program)"
  exit 1
}
exit 0
