Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

<#
scripts/Test-CodexCatalogSweep.py runs one real Codex turn per catalog model. The sweep itself spends
model calls and is never run here; this test covers the offline parts only:
- --selftest: the verifier passes a real copy plus a finished shell command and fails each way a model can cheat or fail;
- usage errors (missing catalog, nothing selected) exit 2 without starting Codex.
#>

$repoRoot = Split-Path -Parent $PSScriptRoot
$script = Join-Path $repoRoot 'scripts/Test-CodexCatalogSweep.py'
$passed = 0
$failed = @()
function Assert-True([bool]$Condition, [string]$Message) {
    if ($Condition) { $script:passed++ } else { $script:failed += $Message }
}
function Invoke-Sweep([string[]]$SweepArgs) {
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $lines = @(& python -I $script @SweepArgs 2>&1 | ForEach-Object { "$_" })
        $code = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $previous
    }
    return [pscustomobject]@{ Exit = $code; Text = ($lines -join "`n") }
}

$self = Invoke-Sweep @('--selftest')
Assert-True ($self.Exit -eq 0 -and $self.Text -match 'selftest: ok') "selftest should pass: $($self.Text)"

$root = Join-Path ([IO.Path]::GetTempPath()) ("sweep-test-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $root | Out-Null
try {
    $missing = Invoke-Sweep @('--catalog', (Join-Path $root 'nope.json'), '--codex', 'not-a-real-codex')
    Assert-True ($missing.Exit -eq 2 -and $missing.Text -match 'cannot read the catalog') "a missing catalog must exit 2: $($missing.Text)"

    $catalog = Join-Path $root 'models.json'
    [IO.File]::WriteAllText($catalog, '{"models":[{"slug":"a-one","visibility":"list"},{"slug":"hidden-one","visibility":"hide"}]}', [Text.UTF8Encoding]::new($false))
    $none = Invoke-Sweep @('--catalog', $catalog, '--codex', 'not-a-real-codex', '--only', 'zzz')
    Assert-True ($none.Exit -eq 2 -and $none.Text -match 'no models selected') "an empty selection must exit 2: $($none.Text)"
    $hiddenOnly = Invoke-Sweep @('--catalog', $catalog, '--codex', 'not-a-real-codex', '--only', 'hidden-')
    Assert-True ($hiddenOnly.Exit -eq 2 -and $hiddenOnly.Text -match 'no models selected') "hidden models are skipped unless asked for: $($hiddenOnly.Text)"
} finally {
    Remove-Item -LiteralPath $root -Recurse -Force -Confirm:$false -ErrorAction SilentlyContinue
}

Write-Host "Test-CodexCatalogSweep: passed=$passed failed=$($failed.Count)"
foreach ($failure in $failed) { Write-Host "  FAIL: $failure" }
Write-Host "RESULT: $passed passed, $($failed.Count) failed"
if ($failed.Count -gt 0) { exit 1 }
exit 0
