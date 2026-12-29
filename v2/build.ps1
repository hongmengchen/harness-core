#requires -Version 7.3
[CmdletBinding()]
param(
    [ValidateSet('All', 'Core', 'Terminal', 'Plugins', 'Desk', 'Installers')]
    [string] $Stage = 'All',
    [ValidateSet('all', 'harness-desk', 'git-branch-manager', 'harness-sessions', 'skill-stats', 'harness-terminal', 'argo-token', 'kube-token', 'npm-token', 'dev-quotes', 'harness-local')]
    [string] $Target = 'all',
    [switch] $Bootstrap,
    [switch] $DryRun,
    [string] $RustBin,
    [switch] $UpdaterArtifacts,
    [string[]] $UpdaterApps = @('harness-desk', 'harness-sessions'),
    [string] $Version = '2.1.0'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
$core = Join-Path $root 'harness-core'
$packer = Join-Path $core 'v2/pack.cjs'
$tauri = Join-Path $core 'node_modules/.bin/tauri.cmd'
$candidate = Join-Path $root 'candidate'
$work = Join-Path $root 'target/v2-local'
$bundleConfig = Join-Path $work 'nsis.json'
$rustTarget = 'x86_64-pc-windows-msvc'
$desktop = @('git-branch-manager', 'harness-sessions', 'skill-stats')
$plugins = $desktop + @('argo-token', 'kube-token', 'npm-token')
$apps = @('harness-desk') + $desktop

function Normalize-SigningSecret([string] $Value) {
    if (-not $Value) { return $Value }
    $normalized = $Value.Trim()
    # GitHub secret editors and copy/paste tools can preserve literal escape
    # sequences instead of line breaks. Tauri expects the original key file
    # format, so normalize only those separators before writing the isolated
    # key file.
    if ($normalized.Contains('\n')) {
        $normalized = $normalized.Replace('\r\n', "`n").Replace('\n', "`n")
    }
    return $normalized
}

$temporaryKeys = [Collections.Generic.List[string]]::new()

function Set-BuildEnvironment([Diagnostics.ProcessStartInfo] $Info, [string] $Directory, [string] $Tool) {
    # Never mutate the caller's profile, npm configuration or signing environment.
    $vars = $Info.Environment
    $vars.Clear()
    foreach ($key in @(
        'Path','PATHEXT','SystemRoot','SystemDrive','WINDIR','ComSpec','ProgramData',
        'ProgramFiles','ProgramFiles(x86)','ProgramW6432','CommonProgramFiles',
        'CommonProgramFiles(x86)','PROCESSOR_ARCHITECTURE','NUMBER_OF_PROCESSORS',
        'INCLUDE','LIB','LIBPATH','VSINSTALLDIR','VCINSTALLDIR','VCToolsInstallDir',
        'WindowsSdkDir','WindowsSDKVersion','UniversalCRTSdkDir','UCRTVersion','GOROOT'
    )) {
        $value = [Environment]::GetEnvironmentVariable($key)
        if ($value) { $vars[$key] = $value }
    }
    $folders = @{
        HOME='home'; USERPROFILE='home'; APPDATA='home/AppData/Roaming'; LOCALAPPDATA='home/AppData/Local'
        TEMP='tmp'; TMP='tmp'; TMPDIR='tmp'; HMCK_V2_ROOT='profile'; XDG_CONFIG_HOME='home/.config'
        XDG_CACHE_HOME='cache'; PNPM_HOME='pnpm'; NPM_CONFIG_CACHE='npm'; GOPATH='go'; GOCACHE='go-build'
        GOMODCACHE='go/pkg/mod'; CARGO_HOME='cargo'; CARGO_TARGET_DIR='rust'; RUSTUP_HOME='rustup'
    }
    foreach ($key in $folders.Keys) {
        $dir = Join-Path $work $folders[$key]
        [void][IO.Directory]::CreateDirectory($dir)
        $vars[$key] = $dir
    }
    if ($RustBin) { $vars['Path'] = "$RustBin;" + $vars['Path'] }
    $vars['CI'] = 'true'
    $vars['PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN'] = 'false'
    $vars['GOMAXPROCS'] = '2'
    $vars['CARGO_BUILD_JOBS'] = '2'
    $vars['PNPM_CONFIG_STORE_DIR'] = Join-Path $work 'pnpm/store'
    $vars['CARGO_PROFILE_RELEASE_OPT_LEVEL'] = 's'
    $vars['CARGO_PROFILE_RELEASE_LTO'] = 'false'
    $vars['CARGO_PROFILE_RELEASE_CODEGEN_UNITS'] = '8'
    $vars['CARGO_NET_GIT_FETCH_WITH_CLI'] = 'true'
    $vars['CARGO_NET_RETRY'] = '4'
    $vars['CARGO_PROFILE_RELEASE_DEBUG'] = '0'
    $vars['HMCK_CANDIDATE'] = $candidate
    if ($Target -eq 'all') { $vars['HD_VERIFY_ALL'] = '1' }
    $vars['GOWORK'] = 'off'
    $vars['GOENV'] = 'off'
    $vars['GOFLAGS'] = '-mod=readonly'
    $vars['NPM_CONFIG_USERCONFIG'] = Join-Path $work 'home/.npmrc'
    $vars['NPM_CONFIG_GLOBALCONFIG'] = Join-Path $work 'home/global.npmrc'
    $vars['NPM_CONFIG_UPDATE_NOTIFIER'] = 'false'
    $vars['ELECTRON_SKIP_BINARY_DOWNLOAD'] = '1'
    if ($Tool -eq $tauri -and $UpdaterArtifacts.IsPresent -and $Directory -in $UpdaterApps) {
        $secretName = 'TAURI_SIGNING_PRIVATE_KEY_' + $Directory.Replace('-', '_').ToUpperInvariant()
        $signingKey = Normalize-SigningSecret ([Environment]::GetEnvironmentVariable($secretName))
        if (-not $signingKey) { $signingKey = Normalize-SigningSecret $env:TAURI_SIGNING_PRIVATE_KEY }
        if ($signingKey) {
            if ([IO.File]::Exists($signingKey)) {
                $keyPath = $signingKey
            } else {
                $keyPath = Join-Path $work ('signing-' + [guid]::NewGuid().ToString('N') + '.key')
                $temporaryKeys.Add($keyPath)
                [IO.File]::WriteAllText($keyPath, $signingKey, [Text.UTF8Encoding]::new($false))
            }
            # Tauri accepts a path in TAURI_SIGNING_PRIVATE_KEY. Keeping the
            # multiline key in the isolated build directory avoids Windows
            # environment transport issues and keeps it out of command arguments.
            $vars['TAURI_SIGNING_PRIVATE_KEY'] = $keyPath
            $vars['TAURI_SIGNING_PRIVATE_KEY_PATH'] = $keyPath
        }
        $passwordName = 'TAURI_SIGNING_PRIVATE_KEY_PASSWORD_' + $Directory.Replace('-', '_').ToUpperInvariant()
        $signingPassword = [Environment]::GetEnvironmentVariable($passwordName)
        if (-not $signingPassword) { $signingPassword = $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD }
        if ($signingPassword) { $vars['TAURI_SIGNING_PRIVATE_KEY_PASSWORD'] = $signingPassword }
    }
    $vars['GIT_CONFIG_NOSYSTEM'] = '1'
    $vars['GIT_CONFIG_GLOBAL'] = Join-Path $work 'home/.gitconfig'
    $vars['GIT_TERMINAL_PROMPT'] = '0'
    # Older desktop build sources can still point at GitHub over SSH.
    $vars['GIT_CONFIG_COUNT'] = '3'
    $vars['GIT_CONFIG_KEY_2'] = 'core.longpaths'
    $vars['GIT_CONFIG_VALUE_2'] = 'true'
    $vars['GIT_CONFIG_KEY_0'] = 'url.https://github.com/.insteadOf'
    $vars['GIT_CONFIG_VALUE_0'] = 'ssh://git@github.com/'
    $vars['GIT_CONFIG_KEY_1'] = 'url.https://github.com/.insteadOf'
    $vars['GIT_CONFIG_VALUE_1'] = 'git@github.com:'
}

function Invoke-BuildStep([string] $Directory, [string] $Tool, [string[]] $Arguments) {
    $display = @($Tool) + $Arguments | ForEach-Object { if ($_ -match '\s') { '"' + $_ + '"' } else { $_ } }
    Write-Host "[$Directory] $($display -join ' ')"
    if ($DryRun) { return }

    $info = [Diagnostics.ProcessStartInfo]::new()
    $info.WorkingDirectory = Join-Path $root $Directory
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.WindowStyle = [Diagnostics.ProcessWindowStyle]::Hidden
    Set-BuildEnvironment $info $Directory $Tool
    if ($RustBin -and $Tool -in @('cargo.exe','rustc.exe')) {
        $executable = Join-Path $RustBin $Tool
        if (-not (Test-Path -LiteralPath $executable -PathType Leaf)) {
            throw "Missing $Tool in -RustBin"
        }
    } else {
        $executable = (Get-Command $Tool -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    }
    if ($Tool.EndsWith('.cmd')) {
        # Drop cmd AutoRun and delayed expansion. Quote the shim and config path
        # independently, including when the checkout contains spaces or &.
        $info.FileName = Join-Path $env:SystemRoot 'System32/cmd.exe'
        $info.Environment['H2_COMMAND'] = $executable
        $info.Environment['H2_CONFIG'] = $bundleConfig
        $tokens = foreach ($arg in $Arguments) {
            if ($arg -eq $bundleConfig) { '"%H2_CONFIG%"' }
            elseif ($arg -in 'plugin:v2','build:index','check:stack' -or $arg -match '^[a-zA-Z0-9._=-]+$') { $arg }
            else { throw "Invalid batch argument: $arg" }
        }
        $info.Arguments = '/d /v:off /s /c ""%H2_COMMAND%" ' + ($tokens -join ' ') + '"'
    } else {
        $info.FileName = $executable
        foreach ($arg in $Arguments) { $info.ArgumentList.Add($arg) }
    }
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $process = [Diagnostics.Process]::Start($info)
    try {
        $outTask = $process.StandardOutput.BaseStream.CopyToAsync([Console]::OpenStandardOutput())
        $errTask = $process.StandardError.BaseStream.CopyToAsync([Console]::OpenStandardError())
        $process.WaitForExit()
        [void]$outTask.GetAwaiter().GetResult()
        [void]$errTask.GetAwaiter().GetResult()
        if ($process.ExitCode -ne 0) { throw "[$Directory] $Tool failed (exit $($process.ExitCode))" }
    } finally {
        $process.Dispose()
    }
}

# Only the pre-migration, reviewed release commits may bootstrap from an
# npm lock. A missing pnpm lock in a current checkout is always an error.
function Test-LegacyProject([string] $Directory) {
    $project = Join-Path $root $Directory
    if (Test-Path -LiteralPath (Join-Path $project 'pnpm-lock.yaml') -PathType Leaf) { return $false }
    $id = $Directory.Split('/')[0]
    $pins = Get-Content (Join-Path $PSScriptRoot 'revisions.json') -Raw | ConvertFrom-Json -AsHashtable
    if (-not $pins.ContainsKey($id) -or -not (Test-Path -LiteralPath (Join-Path $project 'package-lock.json') -PathType Leaf)) {
        throw "Missing pnpm-lock.yaml in $Directory"
    }
    $actual = git -C $project rev-parse HEAD
    if ($LASTEXITCODE -or $actual -cne $pins[$id]) { throw "Unpinned legacy source in $Directory" }
    git -C $project diff --quiet HEAD -- package.json package-lock.json
    if ($LASTEXITCODE) { throw "Modified legacy dependencies in $Directory" }
    return $true
}

function Initialize-NodeProject([string] $Directory) {
    $legacy = Test-LegacyProject $Directory
    if (-not $Bootstrap) { return }
    if ($legacy) {
        Invoke-BuildStep $Directory 'npm.cmd' @('ci','--include=dev','--ignore-scripts','--no-fund','--no-audit')
    } else {
        Invoke-BuildStep $Directory 'pnpm.cmd' @('install','--frozen-lockfile','--ignore-scripts')
    }
}

if (-not $DryRun -and (-not $IsWindows -or [Runtime.InteropServices.RuntimeInformation]::OSArchitecture -ne 'X64')) {
    throw 'This build requires Windows x64.'
}
$singleTarget = $Target -ne 'all'
$selectedPlugins = @(if (-not $singleTarget) { $plugins + @('dev-quotes', 'harness-local') } elseif ($Target -eq 'harness-desk') { $plugins } elseif ($Target -in $plugins -or $Target -in 'dev-quotes','harness-local') { $Target })
$selectedApps = @(if (-not $singleTarget) { $apps } elseif ($Target -in $apps) { $Target })
$requiredRepos = if (-not $singleTarget -or $Target -eq 'harness-desk') {
    $selectedPlugins + @('harness-core', 'harness-desk')
} else {
    @('harness-core', $Target)
}
foreach ($repo in $requiredRepos) {
    if (-not (Test-Path -LiteralPath (Join-Path $root $repo) -PathType Container)) { throw "Missing checkout: $repo" }
}
if (($Target -eq 'all' -and $Stage -in 'All','Terminal') -or $Target -eq 'harness-terminal') {
    if (-not (Test-Path -LiteralPath (Join-Path $root 'harness-terminal') -PathType Container)) {
        throw 'Missing checkout: harness-terminal (required by the Terminal stage)'
    }
}
if (-not $DryRun -and $Stage -in 'All','Plugins','Installers') {
        if ($RustBin) {
            $RustBin = (Resolve-Path -LiteralPath $RustBin).Path
        } else {
            # Invoke the installed compiler directly. Avoid a rustup proxy trying
            # to install a toolchain into the isolated home on first use.
            $rustup = $env:RUSTUP_HOME ?? (Join-Path $env:USERPROFILE '.rustup')
            $stable = Join-Path $rustup "toolchains/stable-$rustTarget/bin"
            if (Test-Path -LiteralPath (Join-Path $stable 'cargo.exe')) { $RustBin = $stable }
        }
        if ($RustBin) {
            foreach ($exe in 'cargo.exe','rustc.exe') {
                if (-not (Test-Path -LiteralPath (Join-Path $RustBin $exe) -PathType Leaf)) {
                    throw "Missing $exe in -RustBin"
                }
            }
        }
}
Write-Host "Root=$root Stage=$Stage Target=$Target Bootstrap=$Bootstrap DryRun=$DryRun"
if (-not $singleTarget -and $Stage -in 'All','Core') {
    Initialize-NodeProject 'harness-core'
    # The test script runs pnpm run build first, producing dist/{worker,service}.cjs.
    Invoke-BuildStep 'harness-core' 'pnpm.cmd' @('test')
    Invoke-BuildStep 'harness-core' 'go.exe' @('test','-count=1','./...')
    if ($Stage -eq 'All' -and (Test-Path -LiteralPath (Join-Path $root 'harness-desk/v2-ui/pnpm-lock.yaml'))) {
        Invoke-BuildStep 'harness-core' 'pnpm.cmd' @('run','check:stack')
    }
} elseif ($singleTarget -and ($selectedPlugins.Count -gt 0 -or $selectedApps.Count -gt 0) -and $Stage -in 'All','Plugins','Desk','Installers') {
    # pack.cjs (adm-zip, dist/manifest-v2.cjs) and Tauri CLI live in harness-core.
    Initialize-NodeProject 'harness-core'
    Invoke-BuildStep 'harness-core' 'pnpm.cmd' @('run','build')
}
if (($Target -eq 'all' -and $Stage -in 'All','Terminal') -or $Target -eq 'harness-terminal') {
    Invoke-BuildStep 'harness-terminal' 'go.exe' @('test','-count=1','./...')
    if (-not $DryRun) { [void][IO.Directory]::CreateDirectory($candidate) }
    Invoke-BuildStep 'harness-terminal' 'go.exe' @('build','-trimpath','-ldflags',"-s -w -X main.version=$Version",'-o',(Join-Path $candidate 'hmck.exe'),'.')
}
if ($selectedPlugins.Count -gt 0 -and $Stage -in 'All','Plugins') {
    foreach ($id in $selectedPlugins) {
        if ($id -in 'git-branch-manager','harness-sessions') {
            Initialize-NodeProject $id
            if (Test-LegacyProject $id) {
                if ($id -eq 'harness-sessions') { Invoke-BuildStep $id 'npm.cmd' @('run','build:index') }
                Invoke-BuildStep $id 'npm.cmd' @('run','plugin')
            } else {
                Invoke-BuildStep $id 'pnpm.cmd' @('run','plugin:v2')
            }
            $nativeManifest = Join-Path $root "$id/native/Cargo.toml"
            if (Test-Path -LiteralPath $nativeManifest) {
                Invoke-BuildStep $id 'cargo.exe' @('build','--release','--locked','--manifest-path',$nativeManifest,'--target',$rustTarget)
                $nativeSource = Join-Path $work "rust/$rustTarget/release/$id-native.exe"
                if (-not (Test-Path -LiteralPath $nativeSource -PathType Leaf)) { throw "[$id] Rust native binary missing" }
                $nativeDist = Join-Path $root "$id/native/dist"
                [void][IO.Directory]::CreateDirectory($nativeDist)
                Copy-Item -LiteralPath $nativeSource -Destination (Join-Path $nativeDist "$id.exe") -Force
            }
        }
        if ($id -eq 'skill-stats') {
            $nativeManifest = Join-Path $root "$id/native/Cargo.toml"
            Invoke-BuildStep $id 'cargo.exe' @('test','--locked','--manifest-path',$nativeManifest)
            Invoke-BuildStep $id 'cargo.exe' @('build','--release','--locked','--manifest-path',$nativeManifest,'--target',$rustTarget)
            $nativeSource = Join-Path $work "rust/$rustTarget/release/$id-native.exe"
            if (-not (Test-Path -LiteralPath $nativeSource -PathType Leaf)) { throw "[$id] Rust native binary missing" }
            $nativeDist = Join-Path $root "$id/native/dist"
            [void][IO.Directory]::CreateDirectory($nativeDist)
            Copy-Item -LiteralPath $nativeSource -Destination (Join-Path $nativeDist "$id.exe") -Force
        }
        if ($id -eq 'skill-stats' -and (Test-Path -LiteralPath (Join-Path $root "$id/pnpm-lock.yaml"))) {
            Initialize-NodeProject $id
            Invoke-BuildStep $id 'pnpm.cmd' @('run','typecheck')
        }
        if ($id -eq 'dev-quotes') { Invoke-BuildStep $id 'node.exe' @('--test') }
        if ($id -eq 'harness-local') {
            $nativeManifest = Join-Path $root "$id/Cargo.toml"
            Invoke-BuildStep $id 'cargo.exe' @('test','--locked','--manifest-path',$nativeManifest)
            Invoke-BuildStep $id 'cargo.exe' @('build','--release','--locked','--manifest-path',$nativeManifest,'--target',$rustTarget)
            $nativeSource = Join-Path $work "rust/$rustTarget/release/$id.exe"
            if (-not (Test-Path -LiteralPath $nativeSource -PathType Leaf)) { throw "[$id] Rust native binary missing" }
            $nativeDist = Join-Path $root "$id/native/dist"
            [void][IO.Directory]::CreateDirectory($nativeDist)
            Copy-Item -LiteralPath $nativeSource -Destination (Join-Path $nativeDist "$id.exe") -Force
        }
        Invoke-BuildStep $id 'node.exe' @($packer,$id,$candidate)
    }
    # Verify all eight packages together, or the six offline packages for a Desk-only build.
    if (-not $singleTarget -or $Target -eq 'harness-desk') {
        Invoke-BuildStep 'harness-core' 'node.exe' @('--test','v2/verify.test.cjs')
    }
}
if (($Target -eq 'all' -or $Target -eq 'harness-desk') -and $Stage -in 'All','Desk') {
    Initialize-NodeProject 'harness-desk/v2-ui'
    $runner = if (Test-LegacyProject 'harness-desk/v2-ui') { 'npm.cmd' } else { 'pnpm.cmd' }
    Invoke-BuildStep 'harness-desk/v2-ui' $runner @('run','build')
    Invoke-BuildStep 'harness-desk' 'node.exe' @($packer,'harness-desk',$candidate)
}
if ($selectedApps.Count -gt 0 -and $Stage -in 'All','Installers') {
    $sign = $UpdaterArtifacts.IsPresent
    if ($sign) {
        foreach ($app in $UpdaterApps) {
            if ($app -notin $apps) { throw "Unknown updater app: $app" }
            if ($selectedApps -notcontains $app) { continue }
            $secretName = 'TAURI_SIGNING_PRIVATE_KEY_' + $app.Replace('-', '_').ToUpperInvariant()
            if (-not [Environment]::GetEnvironmentVariable($secretName) -and -not $env:TAURI_SIGNING_PRIVATE_KEY) {
                throw "UpdaterArtifacts requires $secretName in the release environment."
            }
        }
    }
    Write-Host "Tauri override: $bundleConfig (useLocalToolsDir=true, NSIS currentUser)"
    foreach ($id in $selectedApps) {
        $config = Get-Content -Raw -LiteralPath (Join-Path $root "$id/src-tauri/tauri.conf.json") | ConvertFrom-Json
        if ($config.bundle.windows.nsis.installMode -cne 'currentUser') {
            throw "[$id] Expected bundle.windows.nsis.installMode=currentUser"
        }
        if (-not $DryRun) {
            [void][IO.Directory]::CreateDirectory($work)
            $override = @{
                bundle = @{
                    useLocalToolsDir = $true
                    createUpdaterArtifacts = $sign -and ($UpdaterApps -contains $id)
                    windows = @{ nsis = @{ installMode = 'currentUser' } }
                }
            } | ConvertTo-Json -Depth 5
            Set-Content -LiteralPath $bundleConfig -Encoding utf8NoBOM -Value $override
        }
        Write-Host "[$id] NSIS currentUser"
        try {
            Invoke-BuildStep $id $tauri @('build','--ci','--bundles','nsis','--target',$rustTarget,'--config',$bundleConfig,'--','--locked')
        } finally {
            foreach ($file in $temporaryKeys) { [IO.File]::Delete($file) }
            $temporaryKeys.Clear()
        }
    }
    Write-Host "NSIS: $(Join-Path $work "rust/$rustTarget/release/bundle/nsis")"
}
if ($DryRun) { Write-Host 'Dry run only. No commands executed or files written.' }
