# Observe only the test application's own controls in the disposable VM.
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
function Assert-RenderedControls([int] $ProcessId, [string] $ProductId) {
    $expected = @{
        'harness-desk' = @('Skill Stats','设置')
        'harness-sessions' = @('本机会话')
        'git-branch-manager' = @('搜索仓库')
        'skill-stats' = @('技能排行','时间范围')
    }[$ProductId]
    if (!$expected) { throw 'Unknown application' }
    $match = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ProcessIdProperty, $ProcessId)
    $end = [DateTime]::UtcNow.AddSeconds(25)
    do {
        $windows = [System.Windows.Automation.AutomationElement]::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, $match)
        $names = @()
        foreach ($w in $windows) {
            try {
                $items = $w.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
                foreach ($item in $items) { $names += $item.Current.Name }
            } catch [System.Windows.Automation.ElementNotAvailableException] { continue }
        }
        $missing = @($expected | Where-Object { ($names -join "`n") -notmatch [regex]::Escape($_) })
        if (!$missing.Count) {
            Write-Host "[$ProductId] rendered $($expected -join ', ')"
            return
        }
        Start-Sleep -Milliseconds 650
    } while ([DateTime]::UtcNow -lt $end)
    throw "Missing rendered controls: $($missing -join ', '), windows=$($windows.Count), elements=$($names.Count)"
}
