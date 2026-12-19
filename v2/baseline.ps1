#requires -Version 7.3
# Freeze the last pre-Tauri cohort. This script only runs on disposable VMs.
$ErrorActionPreference = 'Stop'
if (!$IsWindows -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or
    $env:GITHUB_ACTIONS -ne 'true' -or $env:GITHUB_REPOSITORY -ne 'hongmengchen/harness-core' -or
    !(Get-Process -Name Runner.Worker -ErrorAction SilentlyContinue)) { throw 'Hosted Actions runner required' }
. "$PSScriptRoot/window-probe.ps1"
$cases = @(
    ,@('harness-desk','Harness Desk','1.13.0','b4257129cf4ba96ac9e2f3faa3f7928dca07f1cf93f18619aab9c03a066c21a6')
    ,@('harness-sessions','Harness Sessions','1.24.0','3f212450e1ca155dabb59cffe2b14dabcb605b366fa58380cc8a7d9805956991')
    ,@('git-branch-manager','Git Branch Manager','1.10.0','c2f6d3878cc48f2d71916333526f6a588e9c90d7a5f870b7cc2d238363f392cd')
    ,@('skill-stats','Skill Stats','0.9.0','3c57d437071d3d0a82df6a17ca89c80b467e8bf2a90b1a6f3f2b388d8e436b09')
)
foreach ($case in $cases) {
    $id,$name,$version,$sha = $case
    $setup = $name.Replace(' ','-') + "-Setup-$version.exe"
    $file = Join-Path $env:RUNNER_TEMP $setup
    $binary = if ($id -eq 'skill-stats') { 'skill-stats.exe' } else { "$name.exe" }
    $programs = Join-Path $env:LOCALAPPDATA 'Programs'
    if (Get-ChildItem $programs -Recurse -File -Filter $binary -ErrorAction SilentlyContinue) { throw 'Prior install' }
    curl.exe -fsSL --retry 3 -o $file "https://github.com/hongmengchen/$id/releases/download/v$version/$setup"
    if ($LASTEXITCODE -or (Get-FileHash $file).Hash -ne $sha) { throw "Bad download of $setup" }
    $p = Start-Process $file -ArgumentList '/S' -WindowStyle Hidden -PassThru -Wait
    if ($p.ExitCode) { throw "Install failed for $id" }
    $images = @(Get-ChildItem $programs -Recurse -File -Filter $binary)
    if ($images.Count -ne 1) { throw "Missing or ambiguous image for $id" }
    $image = $images[0]
    $size = (Get-ChildItem $image.DirectoryName -File -Recurse | Measure-Object -Property Length -Sum).Sum
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $app = Start-Process $image.FullName -WindowStyle Hidden -PassThru
    $first = $null
    do {
        $app.Refresh()
        if ($app.HasExited) { throw "Early exit of $id" }
        if (!$first -and [WindowProbe]::Found($app.Id)) { $first = $clock.ElapsedMilliseconds }
        Start-Sleep -Milliseconds 50
    } while ($clock.ElapsedMilliseconds -lt 10000)
    $snapshot = Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,WorkingSetSize,CreationDate
    $tree = @($snapshot | Where-Object ProcessId -eq $app.Id)
    do {
        $count = $tree.Count
        $tree += @($snapshot | Where-Object { $_.ParentProcessId -in $tree.ProcessId -and $_.ProcessId -notin $tree.ProcessId })
    } while ($tree.Count -gt $count)
    $rss = ($tree | Measure-Object -Property WorkingSetSize -Sum).Sum
    $record = [ordered]@{ product=$id;version=$version;download=(Get-Item $file).Length;installed=$size;windowMs=$first;rss=$rss;processes=$tree.Count }
    Write-Host ($record | ConvertTo-Json -Compress)
    ($record | ConvertTo-Json -Compress) | Add-Content $env:GITHUB_STEP_SUMMARY
    $app.Kill($true)
    if (!$app.WaitForExit(10000)) { throw "Could not stop $id" }
    $remove = @(Get-ChildItem $image.DirectoryName -File -Filter 'Uninstall*.exe')
    if ($remove.Count -ne 1) { throw 'Unexpected uninstaller' }
    Start-Process $remove[0].FullName -ArgumentList '/S' -WindowStyle Hidden -Wait
    Start-Sleep -Seconds 5
    if (Test-Path $image.FullName) { throw "Uninstall failed for $id" }
}
