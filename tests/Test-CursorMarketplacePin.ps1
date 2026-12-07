#Requires -Version 7
# Sync-CursorMarketplaces must never call a stale Cursor pin 'unchanged'.
# Cursor pins a marketplace to the commit it resolved when added, and
# `marketplace update` only re-indexes that pin, so a registered marketplace
# whose pin lags the remote HEAD serves stale plugins (2026-12-02: the merged
# dispatch skill never reached Cursor while sync reported 'unchanged').
# Audit reports it as drift; apply re-registers it (remove, then add) and
# verifies the new pin; an unreadable remote changes nothing.
$ErrorActionPreference = 'Stop'
$script = Join-Path $PSScriptRoot '..\scripts\Sync-AgentHub.ps1'
$ast = [System.Management.Automation.Language.Parser]::ParseFile($script, [ref]$null, [ref]$null)
foreach ($name in 'ConvertTo-GitHubHttpsUrl', 'Sync-CursorMarketplaces') {
    $fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name }, $true)
    if (-not $fn) { throw "$name not found in Sync-AgentHub.ps1" }
    . ([scriptblock]::Create($fn.Extent.Text))
}

$url = 'https://github.com/o/agenthub'
$old = 'a' * 40
$new = 'b' * 40
$market = [pscustomobject]@{ name = 'agenthub'; gitUrl = $url }

# Seams replaced with an in-memory Cursor account and remote.
function Get-CursorAgentCli { return 'cursor-agent' }
function Get-GitRemoteHead { param([string]$Url) return $script:remoteHead }
function Invoke-CursorAgentCli {
    param($Cli, [string[]]$Arguments)
    $verb = $Arguments[2]
    if ($verb -eq 'list') {
        $rows = @($script:registry | ForEach-Object { [pscustomobject]@{ name = $_.name; gitUrl = $_.gitUrl; gitRef = $_.gitRef } })
        return [pscustomobject]@{ exitCode = 0; output = (ConvertTo-Json -InputObject $rows -Depth 3) }
    }
    $script:mutations += $verb
    if ($verb -eq 'remove') { $script:registry = @($script:registry | Where-Object name -NE $Arguments[3]) }
    if ($verb -eq 'add' -and -not $script:addFails) {
        $script:registry = @($script:registry) + [pscustomobject]@{ name = 'agenthub'; gitUrl = $Arguments[3]; gitRef = $script:remoteHead }
    }
    $code = if ($verb -eq 'add' -and $script:addFails) { 1 } else { 0 }
    return [pscustomobject]@{ exitCode = $code; output = '' }
}

$cases = @(
    @{ Name = 'current pin is unchanged and untouched'; Pin = $old; Head = $old; WhatIf = $false; Status = 'unchanged'; Mutations = ''; Detail = 'the remote HEAD' }
    @{ Name = 'stale pin is drift on audit, nothing mutated'; Pin = $old; Head = $new; WhatIf = $true; Status = 'drift'; Mutations = ''; Detail = 'stale plugins' }
    @{ Name = 'stale pin is re-registered at the remote HEAD on apply'; Pin = $old; Head = $new; WhatIf = $false; Status = 'updated'; Mutations = 'remove,add'; Detail = "at the remote HEAD $new" }
    @{ Name = 'failed re-registration is failed, not updated'; Pin = $old; Head = $new; WhatIf = $false; AddFails = $true; Status = 'failed'; Mutations = 'remove,add'; Detail = 'not registered' }
    @{ Name = 'unreadable remote changes nothing and says so'; Pin = $old; Head = ''; WhatIf = $false; Status = 'unchanged'; Mutations = ''; Detail = 'could not be read' }
    @{ Name = 'unregistered marketplace is still added'; Pin = $null; Head = $new; WhatIf = $false; Status = 'updated'; Mutations = 'add'; Detail = 'Registered.' }
)

$failed = 0
foreach ($case in $cases) {
    $script:registry = if ($case.Pin) { @([pscustomobject]@{ name = 'agenthub'; gitUrl = $url; gitRef = $case.Pin }) } else { @() }
    $script:remoteHead = $case.Head
    $script:mutations = @()
    $script:addFails = [bool]$case.AddFails
    $result = @(Sync-CursorMarketplaces -Marketplaces @($market) -WhatIf:$case.WhatIf)[0]
    $problems = @()
    if ($result.status -ne $case.Status) { $problems += "status=$($result.status) (expected $($case.Status))" }
    if (($script:mutations -join ',') -ne $case.Mutations) { $problems += "mutations='$($script:mutations -join ',')' (expected '$($case.Mutations)')" }
    if ([string]$result.detail -notlike "*$($case.Detail)*") { $problems += "detail '$($result.detail)' lacks '$($case.Detail)'" }
    if ($problems) { Write-Host "FAIL: $($case.Name) -- $($problems -join '; ')"; $failed++ } else { Write-Host "PASS: $($case.Name)" }
}
Write-Host "RESULT: $($cases.Count - $failed) passed, $failed failed"
if ($failed) { exit 1 }
