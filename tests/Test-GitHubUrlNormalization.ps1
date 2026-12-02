#Requires -Version 7
# ConvertTo-GitHubHttpsUrl decides whether a Cursor marketplace is AgentHub's own.
# An origin that uses an SSH host alias must normalize to the same https URL
# Cursor records, or the private marketplace is reported unmanaged forever.
$ErrorActionPreference = 'Stop'
$script = Join-Path $PSScriptRoot '..\scripts\Sync-AgentHub.ps1'
$ast = [System.Management.Automation.Language.Parser]::ParseFile($script, [ref]$null, [ref]$null)
$fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'ConvertTo-GitHubHttpsUrl' }, $true)
if (-not $fn) { throw 'ConvertTo-GitHubHttpsUrl not found in Sync-AgentHub.ps1' }
. ([scriptblock]::Create($fn.Extent.Text))

$cases = [ordered]@{
    'git@github.com:shmindmaster/agenthub.git'                    = 'https://github.com/shmindmaster/agenthub'
    'git@github-shmindmaster:shmindmaster/agenthub-private.git'   = 'https://github.com/shmindmaster/agenthub-private'
    'https://github.com/shmindmaster/agenthub-private'            = 'https://github.com/shmindmaster/agenthub-private'
    'https://github.com/shmindmaster/agenthub.git/'               = 'https://github.com/shmindmaster/agenthub'
    'ssh://git@github.com/shmindmaster/agenthub.git'              = 'https://github.com/shmindmaster/agenthub'
    'git@gitlab.com:someone/repo.git'                             = 'git@gitlab.com:someone/repo'
}
$failed = 0
foreach ($in in $cases.Keys) {
    $got = ConvertTo-GitHubHttpsUrl $in
    if ($got -ceq $cases[$in]) { Write-Host "PASS: $in" } else { Write-Host "FAIL: $in -> $got (expected $($cases[$in]))"; $failed++ }
}
Write-Host "RESULT: $($cases.Count - $failed) passed, $failed failed"
if ($failed) { exit 1 }
