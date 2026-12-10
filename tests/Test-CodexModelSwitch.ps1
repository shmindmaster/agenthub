Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

<#
scripts/Test-CodexModelSwitch.py runs real Codex threads that switch models mid-thread. The runs spend
model calls and are never made here; this test covers the offline parts only:
- --selftest: the turn judge passes a finished turn with the token (and a shell command when one is
  needed), fails a failed turn, ignores Codex's model-switch and skills notices, and files a switch row
  as case c for the model switched into and case d for the one switched out of;
- usage errors (no models, unreadable catalog) exit 2 without starting Codex.
#>

$repoRoot = Split-Path -Parent $PSScriptRoot
$script = Join-Path $repoRoot 'scripts/Test-CodexModelSwitch.py'
$passed = 0
$failed = @()
function Assert-True([bool]$Condition, [string]$Message) {
    if ($Condition) { $script:passed++ } else { $script:failed += $Message }
}
function Invoke-Switch([string[]]$SwitchArgs) {
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $lines = @(& python -I $script @SwitchArgs 2>&1 | ForEach-Object { "$_" })
        $code = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $previous
    }
    return [pscustomobject]@{ Exit = $code; Text = ($lines -join "`n") }
}

$self = Invoke-Switch @('--selftest')
Assert-True ($self.Exit -eq 0 -and $self.Text -match 'selftest passed') "selftest should pass: $($self.Text)"

$none = Invoke-Switch @('--codex', 'not-a-real-codex')
Assert-True ($none.Exit -eq 2 -and $none.Text -match 'no models') "no models must exit 2: $($none.Text)"

$missing = Invoke-Switch @('--catalog', (Join-Path ([IO.Path]::GetTempPath()) ('nope-' + [guid]::NewGuid().ToString('N') + '.json')), '--codex', 'not-a-real-codex')
Assert-True ($missing.Exit -eq 2 -and $missing.Text -match 'cannot read the catalog') "a missing catalog must exit 2: $($missing.Text)"

Write-Host "Test-CodexModelSwitch: passed=$passed failed=$($failed.Count)"
foreach ($failure in $failed) { Write-Host "  FAIL: $failure" }
Write-Host "RESULT: $passed passed, $($failed.Count) failed"
if ($failed.Count -gt 0) { exit 1 }
exit 0
