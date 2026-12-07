#Requires -Version 5.1
<#
The shared AWS app template (ci/aws-app): renderer, local runner and CloudFront
router behaviour, run with node --test. Nothing here calls AWS.
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$repoRoot = [IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot))
$templateDir = Join-Path (Join-Path $repoRoot 'ci') 'aws-app'
$tests = @(Get-ChildItem -LiteralPath $templateDir -File -Filter '*.test.mjs' | Sort-Object Name | ForEach-Object FullName)
if (-not $tests.Count) {
    Write-Output 'FAIL: no tests found under ci/aws-app'
    Write-Output 'RESULT: 0 passed, 1 failed'
    exit 1
}

$previous = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
$output = & node --test @tests 2>&1 | Out-String
$code = $LASTEXITCODE
$ErrorActionPreference = $previous
Write-Output $output
if ($code -eq 0) {
    Write-Output 'RESULT: 1 passed, 0 failed'
} else {
    Write-Output 'RESULT: 0 passed, 1 failed'
}
exit $code
