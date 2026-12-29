# Keep the application secret out of this step. Only consume a successful
# full release from the current official Core and the current application.
[CmdletBinding()]
param([Parameter(Mandatory)][ValidateSet('skill-stats','git-branch-manager')][string] $Id)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$repo = 'hongmengchen/harness-core'
$run = $env:CORE_RUN
if ($env:GITHUB_REPOSITORY -cne "hongmengchen/$Id" -or $env:GITHUB_REF -cne 'refs/heads/main' -or
    $env:GITHUB_EVENT_NAME -cne 'workflow_dispatch' -or $run -cnotmatch '^[1-9][0-9]+$') { throw 'Invalid signing context' }
# The application token can be scoped to this repository. Public metadata
# is sufficient to check the workflow, commit and artifact name. A failed
# download still requires a new build from the verified revisions.
function Get-ReleaseMetadata([string] $Suffix) {
    $uri = "repos/$repo/actions/runs/$run$Suffix"
    $json = gh api $uri 2>$null
    if (!$LASTEXITCODE) { return ($json | ConvertFrom-Json) }
    return Invoke-RestMethod -Uri "https://api.github.com/$uri" -Headers @{Accept='application/vnd.github+json'}
}
$source = Get-ReleaseMetadata ''
if ($source.conclusion -ne 'success' -or $source.path -cne '.github/workflows/v2-release-build.yml' -or
    $source.event -ne 'workflow_dispatch' -or $source.head_repository.full_name -cne $repo -or
    $source.head_branch -cne 'main' -or $source.head_sha -cne (git -C harness-core rev-parse HEAD)) { throw 'Untrusted release build' }
$pins = Get-Content -LiteralPath harness-core/v2/revisions.json -Raw | ConvertFrom-Json -AsHashtable
if ($pins[$Id] -cne $env:GITHUB_SHA -or $env:GITHUB_SHA -cne (git -C $Id rev-parse HEAD)) { throw 'Application revision changed' }
$meta = Get-ReleaseMetadata '/artifacts'
$items = @($meta.artifacts | Where-Object { !$_.expired -and $_.name -cmatch '^desktop-v2-release-all-2\.\d+\.\d+$' })
if ($items.Count -ne 1) { throw 'Expected one full release' }
$app = Get-Content -LiteralPath "$Id/src-tauri/tauri.conf.json" -Raw | ConvertFrom-Json
$version = $app.version
if ($version -cnotmatch '^2\.\d+\.\d+$') { throw 'Expected a stable application version' }
$name = "$($app.productName)_${version}_x64-setup.exe"
$bundle = 'target/v2-local/rust/x86_64-pc-windows-msvc/release/bundle/nsis'
pnpm -C harness-core install --frozen-lockfile --ignore-scripts
if ($LASTEXITCODE) { throw 'Cannot install the pinned build tools' }
gh run download $run -R $repo -n $items[0].name --dir official
if (!$LASTEXITCODE) {
    $mode = 'release'
    $resolved = Get-Content -LiteralPath official/revisions.json -Raw | ConvertFrom-Json -AsHashtable
    if ($resolved['harness-core'] -cne $source.head_sha -or $resolved[$Id] -cne $pins[$Id]) { throw 'Artifact source mismatch' }
    $installer = "official/$bundle/$name"
    $expected = (Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash.ToLowerInvariant() + '  ' + $name
    $sums = @(Get-Content -LiteralPath official/candidate/SHA256SUMS | Where-Object { $_ -ceq $expected })
    if ($sums.Count -ne 1) { throw 'Installer checksum mismatch' }
} else {
    # A repository-scoped read token may not download another repository's
    # artifact. Rebuild from the two verified commits without signing access.
    $mode = 'rebuild'
    $installer = "$bundle/$name"
    $cargo = Split-Path (rustup which cargo)
    if ($LASTEXITCODE) { throw 'Rust compiler not found' }
    ./harness-core/v2/build.ps1 -Stage All -Target $Id -Bootstrap -Version $version -RustBin $cargo
    if ($LASTEXITCODE) { throw 'Rebuild failed' }
}
New-Item -ItemType Directory -Path signed -ErrorAction Stop | Out-Null
Copy-Item -LiteralPath $installer -Destination signed
[ordered]@{
    app = $Id
    commit = $env:GITHUB_SHA
    core = $source.head_sha
    run = $run
    mode = $mode
    sha256 = (Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash.ToLowerInvariant()
} | ConvertTo-Json | Set-Content -LiteralPath signed/provenance.json -Encoding utf8NoBOM
Write-Host "Verified $Id $version ($mode)"
