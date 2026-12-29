#requires -Version 7.3
<#
.SYNOPSIS
  Exercise the four audited NSIS bundles on a fresh GitHub-hosted Windows x64 VM.
.EXAMPLE
  ./harness-core/v2/installed.ps1 -InstallerDir ./target/v2-local/rust/x86_64-pc-windows-msvc/release/bundle/nsis
.NOTES
  Use only reviewed artifacts in a separate disposable job, without secrets.
  Keep candidate/SHA256SUMS alongside the extracted build when available.
  The VM, including its HKCU and synthetic profiles, is discarded after the job.
#>
[CmdletBinding()]
param([Parameter(Mandatory)][ValidateNotNullOrEmpty()][string] $InstallerDir)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Assert-HostedRunner {
    # Reject before resolving the installer path, touching profiles or spawning anything.
    if (-not $IsWindows -or $env:GITHUB_ACTIONS -cne 'true' -or
        $env:RUNNER_ENVIRONMENT -cne 'github-hosted' -or $env:RUNNER_OS -cne 'Windows' -or
        $env:RUNNER_ARCH -cne 'X64' -or [Runtime.InteropServices.RuntimeInformation]::ProcessArchitecture -ne 'X64' -or
        $env:GITHUB_RUN_ID -notmatch '^[1-9][0-9]*$') {
        throw 'Refusing installation: requires a disposable GitHub-hosted Windows x64 Actions runner.'
    }
    foreach ($dir in @($env:RUNNER_TEMP, $env:GITHUB_WORKSPACE)) {
        if ($dir -notmatch '^[A-Za-z]:\\' -or -not [IO.Directory]::Exists($dir)) {
            throw 'Missing local GitHub runner directories.'
        }
    }
    # A developer shell with copied CI variables is not a job step.
    $ancestor = $PID
    for ($depth = 0; $depth -lt 12 -and $ancestor -gt 0; $depth++) {
        $row = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId=$ancestor" -Property Name,ParentProcessId
        if (-not $row) { break }
        if ($row.Name -eq 'Runner.Worker.exe') { return }
        $ancestor = $row.ParentProcessId
    }
    throw 'Refusing installation outside a GitHub Actions runner worker.'
}

Assert-HostedRunner
. "$PSScriptRoot/window-probe.ps1"
. "$PSScriptRoot/rendered.ps1"

function Assert-PlainPath([string] $Path) {
    if ($Path -notmatch '^[A-Za-z]:\\' -or $Path.Substring(2).Contains(':')) { throw 'Expected a local path.' }
    for ($cursor = $Path; $cursor; $cursor = [IO.Path]::GetDirectoryName($cursor)) {
        if ((Test-Path -LiteralPath $cursor) -and
            ((Get-Item -LiteralPath $cursor -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw "Unexpected link in test path: $cursor"
        }
    }
}

function Get-InstallPlan([string] $Directory) {
    $products = [ordered]@{
        'harness-desk' = 'Harness Desk'
        'git-branch-manager' = 'Git Branch Manager'
        'harness-sessions' = 'Harness Sessions'
        'skill-stats' = 'Skill Stats'
    }
    $files = @(Get-ChildItem -LiteralPath $Directory -File -Filter '*-setup.exe')
    if ($files.Count -ne 4) { throw "Expected four NSIS installers, found $($files.Count)." }
    $sumPaths = @(
        (Join-Path $Directory 'SHA256SUMS')
        (Join-Path $env:GITHUB_WORKSPACE 'candidate/SHA256SUMS')
    ) | Select-Object -Unique
    $lists = @($sumPaths | Where-Object { [IO.File]::Exists($_) })
    if (!$lists.Count) { Write-Warning 'No audit manifest supplied. Reporting computed hashes only.' }
    foreach ($id in $products.Keys) {
        # audit.cjs names the artifact <productName>_<version>_x64-setup.exe.
        $label = [regex]::Escape($products[$id])
        $pattern = "^(?<product>$label(?: 2)?)_(?<version>2\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)_x64-setup\.exe$"
        $matching = @($files | Where-Object { $_.Name -cmatch $pattern })
        if ($matching.Count -ne 1) { throw "[$id] Missing or ambiguous Windows x64 v2 installer." }
        $file = $matching[0]
        Assert-PlainPath $file.FullName
        $parsed = [regex]::Match($file.Name, $pattern)
        $name = $parsed.Groups['product'].Value
        $version = $parsed.Groups['version'].Value
        $config = Join-Path $env:GITHUB_WORKSPACE "$id/src-tauri/tauri.conf.json"
        if ([IO.File]::Exists($config)) {
            $app = Get-Content -LiteralPath $config -Raw | ConvertFrom-Json
            if ($app.productName -cne $name -or $app.version -cne $version -or
                $app.identifier -notmatch '\.v2\.' -or $app.bundle.windows.nsis.installMode -cne 'currentUser') {
                throw "[$id] Installer does not match the v2 currentUser build configuration."
            }
        }
        $hash = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash
        foreach ($list in $lists) {
            $sumPattern = '^[a-fA-F0-9]{64}  ' + [regex]::Escape($file.Name) + '$'
            $entries = @(Get-Content -LiteralPath $list | Where-Object { $_ -cmatch $sumPattern })
            if ($entries.Count -ne 1 -or $entries[0].Substring(0,64) -ne $hash) {
                throw "[$id] Missing, duplicate or incorrect SHA256SUMS entry."
            }
        }
        Write-Host "[$id] $($file.Name) SHA256=$hash"
        [pscustomobject]@{
            Id = $id; Name = $name; Version = $version; Installer = $file.FullName; Hash = $hash
            Key = "Software\Microsoft\Windows\CurrentVersion\Uninstall\$name"
        }
    }
}

function Get-Registration([string] $Key) {
    $item = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($Key)
    if ($null -eq $item) { return }
    try {
        $entry = @{}
        foreach ($name in 'DisplayName','DisplayVersion','InstallLocation','UninstallString','MainBinaryName') {
            $entry[$name] = ([string]$item.GetValue($name, '')).Trim('"')
        }
        return $entry
    } finally { $item.Dispose() }
}

function New-TestProfiles($Products, [string] $HomeDir) {
    # dirs::home_dir / data_local_dir can resolve Windows known folders even
    # with environment overrides. Refuse pre-existing data in either view.
    $user = [Environment]::GetFolderPath('UserProfile')
    $local = [Environment]::GetFolderPath('LocalApplicationData')
    $roots = @(
        (Join-Path $user '.config/hmck')
        (Join-Path $HomeDir '.config/hmck')
        (Join-Path $local 'hmck')
        (Join-Path $HomeDir 'AppData/Local/hmck')
    )
    foreach ($root in $roots) {
        Assert-PlainPath $root
        if (Test-Path -LiteralPath $root) { throw 'Expected a clean runner without existing HMCK data.' }
    }
    $markers = @{}
    foreach ($product in $Products) {
        $id = $product.Id
        $legacy = if ($id -eq 'harness-desk') { 'settings.json' } else { 'desktop.json' }
        foreach ($root in $roots) {
            foreach ($relative in "$id/$legacy", "v2/$id/desktop-v2.json") {
                $path = Join-Path $root $relative
                [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($path))
                $data = @{ theme='system'; pet=$false; autostart=$false; fixture=[guid]::NewGuid().ToString('N') }
                $bytes = [Text.Encoding]::UTF8.GetBytes(($data | ConvertTo-Json -Compress))
                $stream = [IO.File]::Open($path, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write)
                try { $stream.Write($bytes, 0, $bytes.Length) } finally { $stream.Dispose() }
                $markers[$path] = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes))
            }
        }
    }
    return $markers
}

function Assert-ProtectedData([hashtable] $Markers) {
    foreach ($path in $Markers.Keys) {
        Assert-PlainPath $path
        if (-not [IO.File]::Exists($path) -or
            (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ne $Markers[$path]) {
            throw "Protected fixture changed or disappeared: $path"
        }
    }
}

function Start-IsolatedProcess([string] $File, [string] $Arguments, [string] $Work) {
    Assert-PlainPath $File
    $info = [Diagnostics.ProcessStartInfo]::new()
    $info.FileName = $File
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.WindowStyle = [Diagnostics.ProcessWindowStyle]::Hidden
    $info.WorkingDirectory = $Work
    $info.Arguments = $Arguments
    $vars = $info.Environment
    $vars.Clear()
    foreach ($key in 'SystemRoot','WINDIR','SystemDrive','ComSpec','ProgramData','ProgramFiles',
        'ProgramFiles(x86)','ProgramW6432','PROCESSOR_ARCHITECTURE','NUMBER_OF_PROCESSORS','PATHEXT') {
        $value = [Environment]::GetEnvironmentVariable($key)
        if ($value) { $vars[$key] = $value }
    }
    $vars['PATH'] = "$env:SystemRoot\System32;$env:SystemRoot;$env:SystemRoot\System32\WindowsPowerShell\v1.0"
    $paths = @{
        HOME='home'; USERPROFILE='home'; LOCALAPPDATA='home/AppData/Local'; APPDATA='home/AppData/Roaming'
        XDG_CONFIG_HOME='home/.config'; XDG_CACHE_HOME='home/.cache'; HMCK_V2_ROOT='home/.config/hmck/v2'
        CODEX_HOME='home/.codex'; CLAUDE_CONFIG_DIR='home/.claude'; WEBVIEW2_USER_DATA_FOLDER='webview'
        TEMP='tmp'; TMP='tmp'; TMPDIR='tmp'
    }
    foreach ($key in $paths.Keys) {
        $dir = Join-Path $Work $paths[$key]
        [void][IO.Directory]::CreateDirectory($dir)
        $vars[$key] = $dir
    }
    $vars['GIT_CONFIG_NOSYSTEM'] = '1'
    $vars['GIT_CONFIG_GLOBAL'] = Join-Path $Work 'home/.gitconfig'
    $vars['GIT_TERMINAL_PROMPT'] = '0'
    $vars['NPM_CONFIG_USERCONFIG'] = Join-Path $Work 'home/.npmrc'
    $vars['KUBECONFIG'] = Join-Path $Work 'home/.kube/config'
    $vars['HMCK_DISABLE_STATS_INDEX'] = '1'
    if ($Arguments -eq '') {
        $vars['WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS'] = '--force-renderer-accessibility'
        $vars['WEBVIEW2_USER_DATA_FOLDER'] = Join-Path $Work ('webview-' + [guid]::NewGuid().ToString('N'))
        $vars['RUST_BACKTRACE'] = '1'
        $info.RedirectStandardError = $true
        $info.StandardErrorEncoding = [Text.Encoding]::UTF8
    }
    return [Diagnostics.Process]::Start($info)
}

function Invoke-Nsis([string] $File, [string] $Arguments, [string] $Work) {
    $process = Start-IsolatedProcess $File $Arguments $Work
    try {
        if (!$process.WaitForExit(180000)) {
            $process.Kill($true)
            [void]$process.WaitForExit(10000)
            throw "NSIS timed out: $File"
        }
        if ($process.ExitCode -ne 0) { throw "NSIS exit code $($process.ExitCode): $File" }
    } finally { $process.Dispose() }
}

function Assert-InstalledApp($Product, [string] $Install) {
    $entry = Get-Registration $Product.Key
    $uninstaller = Join-Path $Install 'uninstall.exe'
    if (!$entry -or $entry.DisplayName -cne $Product.Name -or $entry.DisplayVersion -cne $Product.Version -or
        $entry.InstallLocation -ne $Install -or $entry.UninstallString -ne $uninstaller -or
        $entry.MainBinaryName -notmatch '^[a-z0-9][a-z0-9 ._-]*\.exe$' -or $entry.MainBinaryName -eq 'uninstall.exe') {
        throw "Registration mismatch for $($Product.Name) at $Install. Found $($entry | ConvertTo-Json -Compress)"
    }
    $main = Join-Path $Install $entry.MainBinaryName
    foreach ($file in $main, $uninstaller) {
        Assert-PlainPath $file
        if (-not [IO.File]::Exists($file)) { throw "Missing installed executable: $file" }
    }
    # NSIS itself is 32-bit. Check the installed application image, not setup.exe.
    $binary = [IO.BinaryReader]::new([IO.File]::OpenRead($main))
    try {
        if ($binary.ReadUInt16() -ne 0x5a4d) { throw 'Missing DOS header.' }
        $binary.BaseStream.Position = 0x3c
        $binary.BaseStream.Position = $binary.ReadUInt32()
        if ($binary.ReadUInt32() -ne 0x4550 -or $binary.ReadUInt16() -ne 0x8664) { throw 'Expected Windows x64 PE.' }
    } finally { $binary.Dispose() }
    $catalog = Join-Path $Install 'payload/catalog.json'
    if ($Product.Id -eq 'harness-desk' -and (Test-Path -LiteralPath $catalog)) {
        # Current installers embed the same six immutable ZIPs as the public catalog.
        Assert-PlainPath $catalog
        $entries = @(Get-Content -LiteralPath $catalog -Raw | ConvertFrom-Json)
        $expected = @('git-branch-manager','harness-sessions','skill-stats','argo-token','kube-token','npm-token')
        if (($entries.Count -ne $expected.Count) -or (Compare-Object $expected $entries.id)) { throw 'Unexpected offline package set' }
        foreach ($info in $entries) {
            $id = $info.id
            $file = Join-Path $Install "payload/packages/$id-plugin.zip"
            Assert-PlainPath $file
            if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $info.sha256) { throw "Bad offline digest for $id" }
            $archive = [IO.Compression.ZipFile]::OpenRead($file)
            try {
                $reader = [IO.StreamReader]::new($archive.GetEntry('plugin.json').Open())
                try { $plugin = $reader.ReadToEnd() | ConvertFrom-Json } finally { $reader.Dispose() }
                if ($plugin.id -cne $id -or $plugin.protocol -ne 2 -or $plugin.version -cne $info.version -or
                    $plugin.entries.service.runtime -cne 'native' -or $plugin.entries.service.file -cne "$id.exe" -or
                    !$archive.GetEntry($plugin.entries.gui) -or !$archive.GetEntry($plugin.entries.service.file)) {
                    throw "Invalid installed package for $id"
                }
            } finally { $archive.Dispose() }
        }
        Write-Host 'PASS six offline package manifests, entry points and hashes'
        return $main
    }
    $ids = if ($Product.Id -eq 'harness-desk') {
        'git-branch-manager','harness-sessions','skill-stats'
    } else { $Product.Id }
    foreach ($id in $ids) {
        $manifest = Join-Path $Install "payload/plugins/$id/plugin.json"
        Assert-PlainPath $manifest
        $plugin = Get-Content -LiteralPath $manifest -Raw | ConvertFrom-Json
        if ($plugin.id -cne $id -or $plugin.protocol -ne 2 -or
            ($Product.Id -eq $id -and $plugin.version -cne $Product.Version)) {
            throw "Invalid installed payload for $id."
        }
        if ($plugin.entries.service.runtime -eq 'native') {
            if ($plugin.entries.service.file -cne "$id.exe") { throw "Unexpected native entry for $id" }
            $service = Join-Path (Split-Path -Parent $manifest) $plugin.entries.service.file
            Assert-PlainPath $service
            if (![IO.File]::Exists($service)) { throw "Missing native service for $id" }
        }
    }
    return $main
}

function Assert-NoResidualProcess([string] $Install, [hashtable] $Observed) {
    $prefix = $Install + '\'
    $deadline = [DateTime]::UtcNow.AddSeconds(20)
    do {
        $remaining = @(Get-CimInstance -ClassName Win32_Process -Property ProcessId,CreationDate,ExecutablePath |
            Where-Object {
                ($_.ExecutablePath -and $_.ExecutablePath.StartsWith($prefix,[StringComparison]::OrdinalIgnoreCase)) -or
                ($Observed.ContainsKey($_.ProcessId) -and $Observed[$_.ProcessId] -eq $_.CreationDate)
            })
        if (!$remaining.Count) { return }
        Start-Sleep -Milliseconds 500
    } while ([DateTime]::UtcNow -lt $deadline)
    throw "Process still running, PIDs: $($remaining.ProcessId -join ', ')"
}

function Get-TestProcessTree([int] $RootId, [object[]] $Snapshot) {
    $tree = @{}
    foreach ($row in $Snapshot) {
        if ($row.ProcessId -eq $RootId) { $tree[$row.ProcessId] = $row; break }
    }
    if (!$tree.Count) { throw 'Application exited before the process sample.' }
    do {
        $previous = $tree.Count
        foreach ($row in $Snapshot) {
            $parent = $tree[$row.ParentProcessId]
            if ($parent -and $row.CreationDate -ge $parent.CreationDate) {
                $tree[$row.ProcessId] = $row
            }
        }
    } while ($tree.Count -gt $previous)
    $tree.Values
}

function Assert-Worker([string]$Id,[string]$Work,[string]$Version) {
    $roots = @((Join-Path ([Environment]::GetFolderPath('UserProfile')) '.config/hmck/v2'),(Join-Path $Work 'home/.config/hmck/v2'))
    $ends = @($roots | ForEach-Object {Join-Path $_ "$Id/runtime/endpoint"} | Where-Object {Test-Path -LiteralPath $_})
    if ($ends.Count -ne 1) {throw "Expected one local endpoint for $Id"}
    $key = [IO.File]::ReadAllText($ends[0])
    if ($key -cnotmatch '^[a-f0-9-]{36}$') {throw 'Invalid endpoint'}
    $pipe=[IO.Pipes.NamedPipeClientStream]::new('.', "hmck-$key", [IO.Pipes.PipeDirection]::InOut,[IO.Pipes.PipeOptions]::Asynchronous)
    try {
        $pipe.Connect(3000)
        $reader=[IO.StreamReader]::new($pipe)
        $writer=[IO.StreamWriter]::new($pipe,[Text.UTF8Encoding]::new($false))
        foreach($method in '$hello','$status') {
            $writer.WriteLine((@{id=$method;method=$method;protocol=2;args=@()}|ConvertTo-Json -Compress))
            $writer.Flush()
            do {
                $line=$reader.ReadLineAsync()
                if (!$line.Wait(5000) -or !$line.Result) {throw "Timeout on $Id"}
                $reply=$line.Result|ConvertFrom-Json -AsHashtable
            } while ($reply['id'] -ne $method)
            if ($reply['error']) {throw "Worker rejected $method"}
            if ($method -eq '$hello' -and $reply.value -ne $Version) {throw "Wrong version for $Id"}
            if ($method -eq '$status' -and ($reply.value.clients -ne 2 -or $reply.value.protocol -ne 2)) {throw "Shared client missing for $Id"}
        }
        Write-Host "[$Id] PASS shared worker version, protocol and two clients"
    } finally { $pipe.Dispose() }
}

function Test-AppProcess($Product, [string] $Main, [string] $Work, [hashtable] $Metrics) {
    $id = $Product.Id
    $observed = @{}
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $app = Start-IsolatedProcess $Main '' $Work
    $stderr = $app.StandardError.ReadToEndAsync()
    try {
        $since = $null
        $stable = $false
        do {
            $app.Refresh()
            if ($app.HasExited) {
                if ($stderr.Wait(3000)) { $stderr.Result -split "`n" | Select-Object -First 20 | ForEach-Object { Write-Host "[$id] $_" } }
                throw "Premature application exit ($($app.ExitCode))."
            }
            if (!$Metrics.Window -and [WindowProbe]::Found($app.Id)) {
                $Metrics.Window = $clock.ElapsedMilliseconds
            }
            if (!$Metrics.Sample -and $clock.ElapsedMilliseconds -ge 10000) {
                $Metrics.Sample = $clock.ElapsedMilliseconds
                $snapshot = @(Get-CimInstance -ClassName Win32_Process -Property Name,ProcessId,ParentProcessId,CreationDate,WorkingSetSize)
                $tree = @(Get-TestProcessTree $app.Id $snapshot)
                $Metrics.Processes = $tree.Count
                $Metrics.WebViews = @($tree | Where-Object { $_.Name -eq 'msedgewebview2.exe' }).Count
                $Metrics.Memory = [long]($tree | Measure-Object -Property WorkingSetSize -Sum).Sum
                foreach ($proc in $tree) { $observed[$proc.ProcessId] = $proc.CreationDate }
            }
            $children = @(Get-CimInstance -ClassName Win32_Process -Filter "ParentProcessId=$($app.Id)" -Property Name,ProcessId,CreationDate)
            foreach ($child in $children) { $observed[$child.ProcessId] = $child.CreationDate }
            $web = @($children | Where-Object { $_.Name -eq 'msedgewebview2.exe' })
            if ($web.Count -gt 0 -and $app.Responding) {
                if ($null -eq $since) { $since = $clock.ElapsedMilliseconds }
                if ($clock.ElapsedMilliseconds - $since -ge 5000) {
                    $Metrics.Ready = $since
                    if ($Metrics.Sample) { $stable = $true; break }
                }
            } else { $since = $null; $Metrics.Ready = $null }
            Start-Sleep -Milliseconds 50
        } while ($clock.Elapsed.TotalSeconds -lt 60)
        $app.Refresh()
        if (!$stable -or $app.HasExited -or $app.MainModule.FileName -ne $Main -or !$app.Responding) {
            throw 'Installed image and live WebView2 did not remain healthy for five seconds.'
        }
        Write-Host "[$id] running PID=$($app.Id) WebView2=$($web[0].ProcessId) children=$($children.Count)"
        Assert-RenderedControls $app.Id $id
        $payload = Join-Path (Split-Path -Parent $Main) 'payload'
        $nodeCount = @($tree | Where-Object Name -eq 'node.exe').Count
        if ($id -eq 'harness-desk' -and (Test-Path -LiteralPath (Join-Path $payload 'catalog.json'))) {
            # HD starts the optional linked service lazily. No Node workers per native plugin.
            if ($nodeCount -gt 1) { throw "Unexpected Node workers in HD: $nodeCount" }
        } elseif ($id -ne 'harness-desk' -and (Test-Path -LiteralPath (Join-Path $payload "plugins/$id/$id.exe"))) {
            $native = @($tree | Where-Object Name -eq "$id.exe")
            if ($nodeCount -or $native.Count -ne 1) { throw "Expected one native $id service and no Node worker" }
            Write-Host "[$id] PASS native background process and WebView"
        } else {
            # Prior candidates used named-pipe Node workers.
            $workers = @(if ($id -eq 'harness-desk') { 'git-branch-manager'; 'harness-sessions' } elseif ($id -ne 'skill-stats') { $id })
            if ($nodeCount -ne $workers.Count) { throw "Expected one Node per shared worker, observed $nodeCount" }
            foreach ($worker in $workers) { Assert-Worker $worker $Work $Product.Version }
        }
        # CloseMainWindow may be unavailable for hidden windows. HD intercepts
        # close to hide in the tray. Never infer process exit from window state.
        $requested = $app.CloseMainWindow()
        $wait = if ($id -eq 'harness-desk' -or !$requested) { 2500 } else { 15000 }
        if ($app.WaitForExit($wait)) {
            if (!$requested -or $app.ExitCode -ne 0) { throw "Unexpected app exit ($($app.ExitCode))." }
            $Metrics.Exit = '正常'
            Write-Host "[$id] window close exited cleanly"
        } elseif ($requested -and $id -ne 'harness-desk') {
            throw 'Application did not exit after a close request.'
        } else {
            Write-Host "[$id] tray/hidden process still alive; terminating only the launched test tree"
            $app.Kill($true)
            if (!$app.WaitForExit(15000)) { throw 'Test process did not exit.' }
            $Metrics.Exit = '测试进程树终止'
        }
    } finally {
        try {
            if (!$app.HasExited) {
                $app.Kill($true)
                if (!$app.WaitForExit(15000)) { throw 'Could not stop the test process.' }
            }
        } finally { $app.Dispose() }
        Assert-NoResidualProcess ([IO.Path]::GetDirectoryName($Main)) $observed
    }
}

function Test-InstalledBundle($Product, [string] $Work, [hashtable] $Markers, [hashtable] $Metrics) {
    $id = $Product.Id
    $install = Join-Path $Work "apps/$id"
    $uninstaller = Join-Path $install 'uninstall.exe'
    Assert-PlainPath $install
    if ((Test-Path -LiteralPath $install) -or (Get-Registration $Product.Key)) {
        throw "[$id] Refusing to replace an existing installation."
    }
    if ((Get-FileHash -LiteralPath $Product.Installer -Algorithm SHA256).Hash -ne $Product.Hash) {
        throw "[$id] Installer changed after preflight."
    }
    $verified = $false
    try {
        # /D= and _?= must be absolute, unquoted and last, even for spaces.
        # /NS suppresses shortcuts. Do not use /R or /DELETEAPPDATA.
        Write-Host "[$id] installing silently"
        Invoke-Nsis $Product.Installer "/S /NS /D=$install" $Work
        Assert-ProtectedData $Markers
        $main = Assert-InstalledApp $Product $install
        $verified = $true
        $Metrics.Size = [long](Get-ChildItem -LiteralPath $install -Recurse -Force -File | Measure-Object -Property Length -Sum).Sum
        Test-AppProcess $Product $main $Work $Metrics
        Assert-ProtectedData $Markers
    } finally {
        try {
            # Run only the contained uninstaller. Never evaluate a registry
            # command string. A private copy with _?= lets NSIS remove the
            # original and gives us the exit code of the actual uninstall.
            if ([IO.File]::Exists($uninstaller)) {
                Assert-PlainPath $uninstaller
                Assert-NoResidualProcess $install @{}
                $copy = Join-Path $Work "remove-$id.exe"
                [IO.File]::Copy($uninstaller, $copy, $false)
                Invoke-Nsis $copy "/S _?=$install" $Work
                if ((Get-Registration $Product.Key) -or (Test-Path -LiteralPath $uninstaller) -or
                    ($verified -and (Test-Path -LiteralPath $main)) -or
                    ((Test-Path -LiteralPath $install) -and (Get-ChildItem -LiteralPath $install -Recurse -Force -File | Select-Object -First 1))) {
                    throw "[$id] Residual uninstall registration or installed files."
                }
                Assert-NoResidualProcess $install @{}
            } elseif ($verified) { throw "[$id] Installed uninstaller disappeared." }
        } finally { Assert-ProtectedData $Markers }
    }
    Write-Host "[$id] PASS install, launch, exit, uninstall and preserved data"
}

function Format-BundleRow($Product, [hashtable] $Metrics) {
    $cells = @($Product.Name, $Product.Version)
    foreach ($key in 'Size','Window','Ready','Sample','Memory','Processes','WebViews','Exit','Result') {
        $value = $Metrics[$key]
        if ($null -eq $value) { $value = '—' }
        elseif ($key -in 'Size','Memory') { $value = '{0:F2} ({1})' -f ($value / 1MB), $value }
        $cells += $value
    }
    return '| ' + ($cells -join ' | ') + ' |'
}

if (!$env:GITHUB_STEP_SUMMARY) { throw 'Missing GitHub Actions step summary.' }
Assert-PlainPath $env:GITHUB_STEP_SUMMARY
$directory = (Resolve-Path -LiteralPath $InstallerDir).ProviderPath
Assert-PlainPath $directory
Assert-PlainPath $env:RUNNER_TEMP
$plan = @(Get-InstallPlan $directory)
foreach ($product in $plan) {
    if (Get-Registration $product.Key) { throw "Already installed: $($product.Name)" }
}
$work = Join-Path $env:RUNNER_TEMP ('hmck-' + [guid]::NewGuid().ToString('N').Substring(0,12))
if (Test-Path -LiteralPath $work) { throw 'Expected a fresh test directory.' }
[void][IO.Directory]::CreateDirectory((Join-Path $work 'apps'))
$markers = New-TestProfiles $plan (Join-Path $work 'home')
Assert-ProtectedData $markers
$failed = @()
@'
### Windows x64 · NSIS 安装实测

安装体积为首次启动前安装目录全部文件的逻辑大小。首窗为首次检测到该进程至少 480×320 的顶层窗口，可用为首次观察到主进程响应且存在 WebView2 子进程，并持续至少 5 秒。隐藏窗口可能没有首窗读数。时间从启动请求开始，以毫秒计，含轮询误差。

启动后约 10 秒采样一次，工作集为主进程及全部在运行后代之和，包含 WebView2 和后台服务，共享页可能重复计入。括号内为字节数，缺失读数显示为 —。

| 应用 | 版本 | 安装 MiB | 首窗 ms | 可用 ms | 实采 ms | 树工作集 MiB | 总进程 | 其中 WebView2 | 退出 | 验证 |
|---|---|---:|---:|---:|---:|---:|---:|---:|---|---|
'@ | Add-Content -LiteralPath $env:GITHUB_STEP_SUMMARY -Encoding utf8NoBOM
foreach ($product in $plan) {
    $metrics = @{ Window=$null; Sample=$null; Result='失败' }
    try {
        Test-InstalledBundle $product $work $markers $metrics
        $metrics.Result = '通过'
    }
    catch {
        $failed += $product.Id
        Write-Warning "[$($product.Id)] $($_.Exception.Message) at line $($_.InvocationInfo.ScriptLineNumber)"
        # Stop immediately if any previous product's fixture was damaged.
        Assert-ProtectedData $markers
    } finally {
        Write-Host (Format-BundleRow $product $metrics)
        Format-BundleRow $product $metrics | Add-Content -LiteralPath $env:GITHUB_STEP_SUMMARY -Encoding utf8NoBOM
    }
}
if ($failed.Count) { throw "Installed-app verification failed: $($failed -join ', ')" }
Write-Host "PASS: all four Windows x64 NSIS bundles, $($markers.Count) protected fixtures."
