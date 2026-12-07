$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$installer = Join-Path $root 'packages/coding-agent-dispatch/kilo/Install-KiloProfiles.ps1'
$tmp = Join-Path ([IO.Path]::GetTempPath()) ('kilo-preserve-' + [guid]::NewGuid().ToString('N'))
try {
    $dir = Join-Path $tmp '.config/kilo'
    New-Item -ItemType Directory -Path $dir -Force | Out-Null
    $path = Join-Path $dir 'kilo.jsonc'
    $fixture = @'
{
  // Custom provider and MCP survive an install.
  "model": "previous/model",
  "provider": { "owner-provider": { "options": { "baseURL": "https://example.test/v1", "apiKey": "{env:OWNER_KEY}" } }, "qwen-token-plan": { "name": "stale" } },
  "mcp": { "owner-server": { "url": "https://example.test/mcp" } },
  "ownerSetting": "keep // this literal"
}
'@
    [IO.File]::WriteAllText($path, $fixture)
    & $installer -UserProfile $tmp -Apply | Out-Null
    $data = Get-Content -Raw -Encoding UTF8 -LiteralPath $path | ConvertFrom-Json
    if ($data.model -ne 'previous/model') { throw 'selected model was not preserved' }
    if ($data.provider.anthropic.options.apiKey -ne '{env:ANTHROPIC_API_KEY}') { throw 'Anthropic environment reference missing' }
    if ($data.provider.'owner-provider'.options.baseURL -ne 'https://example.test/v1') { throw 'owner provider lost' }
    if ($data.provider.'qwen-token-plan'.options.apiKey -ne '{env:QWEN_TOKEN_PLAN_API_KEY}') { throw 'managed provider not updated' }
    if ($data.mcp.'owner-server'.url -ne 'https://example.test/mcp' -or $data.ownerSetting -ne 'keep // this literal') { throw 'owner settings lost' }
    $before = [IO.File]::ReadAllText($path)
    & $installer -UserProfile $tmp -Apply | Out-Null
    if ([IO.File]::ReadAllText($path) -cne $before) { throw 'second apply changed settings' }
    [IO.File]::WriteAllText($path, '{ invalid')
    $failed = $false
    try { & $installer -UserProfile $tmp -Apply | Out-Null } catch { $failed = $true }
    if (-not $failed -or [IO.File]::ReadAllText($path) -ne '{ invalid') { throw 'invalid existing settings were not preserved' }
    Remove-Item -LiteralPath $path
    $agentPath = Join-Path $dir 'agent/peer.md'
    [IO.File]::WriteAllText($agentPath, 'owner profile')
    & $installer -UserProfile $tmp -Apply -SettingsOnly | Out-Null
    if (-not (Test-Path -LiteralPath $path) -or [IO.File]::ReadAllText($agentPath) -ne 'owner profile') { throw 'fresh settings-only install failed or altered profile' }
    Write-Host 'PASS: Kilo installer retains extra providers and MCP settings, is idempotent, and refuses invalid settings.'
} finally {
    if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Recurse -Force }
}
