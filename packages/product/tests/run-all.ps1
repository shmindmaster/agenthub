$ErrorActionPreference = 'Stop'

& (Join-Path $PSScriptRoot 'validate-plugin.ps1')
& (Join-Path $PSScriptRoot 'validate-runtime.ps1')
& (Join-Path $PSScriptRoot 'validate-demo-readiness.ps1')
& (Join-Path $PSScriptRoot 'validate-kits.ps1')
node --test (Join-Path $PSScriptRoot 'e2b-analysis.test.mjs')
if ($LASTEXITCODE -ne 0) { throw 'E2B analysis tests failed.' }

'PASS: all product plugin tests completed.'
