#Requires -Version 7
# Codex installs a plugin from its marketplace entry, which can name a
# Codex-specific package (example-private ah-docwise -> packages/docwise-codex).
# The plugin audit must compare the Codex cache against that package; comparing
# it against the capability's canonical package reported permanent drift
# (2026-12-03).
$ErrorActionPreference = 'Stop'
$script = Join-Path $PSScriptRoot '..\scripts\Sync-Plugins.ps1'
$ast = [System.Management.Automation.Language.Parser]::ParseFile($script, [ref]$null, [ref]$null)
foreach ($name in 'Read-Document', 'Get-CodexMarketplaceSource') {
    $fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name }, $true)
    if (-not $fn) { throw "$name not found in Sync-Plugins.ps1" }
    . ([scriptblock]::Create($fn.Extent.Text))
}

$base = Join-Path ([IO.Path]::GetTempPath()) ("codex-source-" + [guid]::NewGuid().ToString('N'))
$public = Join-Path $base 'public'
$private = Join-Path $base 'private'
$failed = 0
$total = 0
function Write-Catalog([string]$Root, [string]$Market, [object[]]$Plugins) {
    $dir = Join-Path $Root '.agents/plugins'
    $null = New-Item -ItemType Directory -Path $dir -Force
    @{ name = $Market; plugins = $Plugins } | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath (Join-Path $dir 'marketplace.json')
}
function New-Package([string]$Path, [string]$Name, [string]$Version, [switch]$Native) {
    $null = New-Item -ItemType Directory -Path $Path -Force
    if ($Native) { $Path = Join-Path $Path '.codex-plugin'; $null = New-Item -ItemType Directory -Path $Path -Force }
    @{ name = $Name; version = $Version } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $Path 'plugin.json')
}
try {
    New-Package (Join-Path $public 'packages/product') 'ah-product' '1.3.2'
    New-Package (Join-Path $private 'packages/docwise-codex') 'ah-docwise' '1.3.3' -Native
    $null = New-Item -ItemType Directory -Path (Join-Path $private 'packages/empty') -Force
    Write-Catalog $public 'agenthub' @(@{ name = 'ah-product'; source = @{ source = 'local'; path = './packages/product' } })
    Write-Catalog $private 'example-private' @(
        @{ name = 'ah-docwise'; source = @{ source = 'local'; path = './packages/docwise-codex' } },
        @{ name = 'ah-empty'; source = @{ source = 'local'; path = './packages/empty' } },
        @{ name = 'ah-remote'; source = @{ source = 'git'; url = 'https://example.invalid/x.git' } }
    )

    $cases = @(
        @{ name = 'native package version differs from portable version'; market = 'example-private'; plugin = 'ah-docwise'; want = (Join-Path $private 'packages/docwise-codex'); version = '1.3.3' },
        @{ name = 'public entry resolves from the public root'; market = 'agenthub'; plugin = 'ah-product'; want = (Join-Path $public 'packages/product'); version = '1.3.2' },
        @{ name = 'unknown plugin falls back (null)'; market = 'example-private'; plugin = 'ah-missing'; want = $null },
        @{ name = 'unknown marketplace falls back (null)'; market = 'nope'; plugin = 'ah-docwise'; want = $null },
        @{ name = 'package without plugin.json falls back (null)'; market = 'example-private'; plugin = 'ah-empty'; want = $null },
        @{ name = 'non-local source falls back (null)'; market = 'example-private'; plugin = 'ah-remote'; want = $null }
    )
    foreach ($case in $cases) {
        $total++
        $got = Get-CodexMarketplaceSource @($public, $private, $null) $case.market $case.plugin
        $want = if ($case.want) { [IO.Path]::GetFullPath($case.want) } else { $null }
        if ((-not $want -and -not $got) -or ($got.path -eq $want -and $got.version -eq $case.version)) { Write-Host "PASS: $($case.name)" }
        else { Write-Host "FAIL: $($case.name) -- got [$got] expected [$want]"; $failed++ }
    }
} finally {
    Remove-Item -LiteralPath $base -Recurse -Force -ErrorAction SilentlyContinue
}
Write-Host "$($total - $failed)/$total passed"
if ($failed) { exit 1 }
