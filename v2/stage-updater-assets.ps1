#requires -Version 7.3
[CmdletBinding()]
param(
    [Parameter(Mandatory)] [string] $BundleDir,
    [Parameter(Mandatory)] [string] $OutputDir,
    [Parameter(Mandatory)] [string] $Version
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$apps = @{
    'harness-desk' = 'Harness Desk 2'
    'git-branch-manager' = 'Git Branch Manager 2'
    'harness-sessions' = 'Harness Sessions 2'
    'skill-stats' = 'Skill Stats 2'
}
$bundle = (Resolve-Path -LiteralPath $BundleDir).Path
Remove-Item -LiteralPath $OutputDir -Recurse -Force -ErrorAction SilentlyContinue
[void][IO.Directory]::CreateDirectory($OutputDir)

foreach ($id in $apps.Keys) {
    $prefix = $apps[$id]
    $installer = Get-ChildItem -LiteralPath $bundle -File -Filter '*.exe' |
        Where-Object { $_.Name.StartsWith($prefix + '_') -and $_.Name.Contains('_' + $Version + '_') } |
        Select-Object -First 1
    if (-not $installer) { throw "Signed installer not found for $id" }
    $signature = Get-Item -LiteralPath ($installer.FullName + '.sig') -ErrorAction Stop
    $manifest = Get-Item -LiteralPath (Join-Path $bundle ($id + '-latest.json')) -ErrorAction Stop
    $dir = Join-Path $OutputDir $id
    [void][IO.Directory]::CreateDirectory($dir)
    $publishedInstallerName = $installer.Name.Replace(' ', '.')
    $publishedSignatureName = ($signature.Name).Replace(' ', '.')
    Copy-Item -LiteralPath $installer.FullName -Destination (Join-Path $dir $publishedInstallerName)
    Copy-Item -LiteralPath $signature.FullName -Destination (Join-Path $dir $publishedSignatureName)
    Copy-Item -LiteralPath $manifest.FullName -Destination (Join-Path $dir 'latest.json')

    $lines = foreach ($file in Get-ChildItem -LiteralPath $dir -File | Sort-Object Name) {
        $hash = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
        "$hash  $($file.Name)"
    }
    Set-Content -LiteralPath (Join-Path $dir 'SHA256SUMS.txt') -Encoding utf8NoBOM -Value $lines
    Write-Host "$id staged in $dir"
}
