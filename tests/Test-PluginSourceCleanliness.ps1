#Requires -Version 7
# Sync-Plugins -Apply deploys straight from the checkout, so anything that
# would deploy unpublished content must block it: a tracked change, or an
# untracked file inside a plugin package or a marketplace manifest folder.
# An untracked file elsewhere deploys nothing and must not block a release
# (2026-12-02: another tool's .cursor/settings.json blocked the deploy and the
# Cursor pin stayed stale).
$ErrorActionPreference = 'Stop'
$script = Join-Path $PSScriptRoot '..\scripts\Sync-Plugins.ps1'
$ast = [System.Management.Automation.Language.Parser]::ParseFile($script, [ref]$null, [ref]$null)
$fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Get-UnpublishedPluginSourceChanges' }, $true)
if (-not $fn) { throw 'Get-UnpublishedPluginSourceChanges not found in Sync-Plugins.ps1' }
. ([scriptblock]::Create($fn.Extent.Text))

$repo = Join-Path ([IO.Path]::GetTempPath()) ("plugin-clean-" + [guid]::NewGuid().ToString('N'))
$failed = 0
$total = 0
try {
    $null = New-Item -ItemType Directory -Path (Join-Path $repo 'packages/x') -Force
    Set-Content -LiteralPath (Join-Path $repo 'packages/x/SKILL.md') -Value 'v1'
    Set-Content -LiteralPath (Join-Path $repo 'README.md') -Value 'readme'
    & git -C $repo init -q
    & git -C $repo -c user.email=t@example.invalid -c user.name=t add -A
    & git -C $repo -c user.email=t@example.invalid -c user.name=t commit -q -m init

    $check = {
        param([string]$Name, [scriptblock]$Arrange, [string[]]$Expected)
        $script:total++
        & $Arrange
        $got = @(Get-UnpublishedPluginSourceChanges -Root $repo | Sort-Object)
        $want = @($Expected | Sort-Object)
        if (($got -join '|') -ceq ($want -join '|')) { Write-Host "PASS: $Name" }
        else { Write-Host "FAIL: $Name -- got [$($got -join ', ')] expected [$($want -join ', ')]"; $script:failed++ }
    }

    & $check 'clean checkout reports nothing' {} @()
    & $check 'untracked file outside plugin trees does not block' {
        $null = New-Item -ItemType Directory -Path (Join-Path $repo '.cursor') -Force
        Set-Content -LiteralPath (Join-Path $repo '.cursor/settings.json') -Value '{}'
    } @()
    & $check 'untracked file inside a package blocks' {
        Set-Content -LiteralPath (Join-Path $repo 'packages/x/extra.md') -Value 'new'
    } @('packages/x/extra.md')
    & $check 'untracked marketplace manifest blocks' {
        $null = New-Item -ItemType Directory -Path (Join-Path $repo '.cursor-plugin') -Force
        Set-Content -LiteralPath (Join-Path $repo '.cursor-plugin/marketplace.json') -Value '{}'
    } @('packages/x/extra.md', '.cursor-plugin/marketplace.json')
    & $check 'tracked change anywhere blocks' {
        Set-Content -LiteralPath (Join-Path $repo 'README.md') -Value 'changed'
    } @('packages/x/extra.md', '.cursor-plugin/marketplace.json', 'README.md')
} finally {
    Remove-Item -LiteralPath $repo -Recurse -Force -ErrorAction SilentlyContinue
}
Write-Host "RESULT: $($total - $failed) passed, $failed failed"
if ($failed) { exit 1 }
