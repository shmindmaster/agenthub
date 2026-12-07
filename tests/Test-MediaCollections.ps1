#Requires -Version 5.1
<#
Behavior tests for the media collection contract (scripts/lib/MediaCollections.ps1): the real
registry (and the private overlay when present) satisfies it, and synthetic registries that bring back
Review stage folders, the retired reviewRoot field, a missing display name, a too-deep or restricted
library root, or a writable reference collection are rejected.
Run: pwsh -NoProfile -File tests/Test-MediaCollections.ps1
#>
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$repoRoot = [IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot))
. (Join-Path $repoRoot 'scripts\lib\MediaCollections.ps1')
$failures = 0
$passes = 0
function Report([string]$Name, [bool]$Ok, [string]$Detail = '') {
  if ($Ok) { Write-Host "PASS: $Name" -ForegroundColor Green; $script:passes++ } else { Write-Host "FAIL: $Name -- $Detail" -ForegroundColor Red; $script:failures++ }
}
function New-Registry { Get-Content -LiteralPath (Join-Path $repoRoot 'registry\product-video-delivery.json') -Raw -Encoding UTF8 | ConvertFrom-Json }
function Find-Row($r, $id) { @($r.products) | Where-Object { $_.productId -eq $id } | Select-Object -First 1 }
function Errors($r, $o = $null) { (@(Test-MediaCollectionRegistry -Delivery $r -Overlay $o) -join '; ') }

$real = Errors (New-Registry)
Report 'real registry satisfies the contract' ($real -eq '') $real

$overlayPath = Join-Path (Split-Path -Parent $repoRoot) 'agenthub-private\privacy\product-video-delivery.json'
if (Test-Path -LiteralPath $overlayPath) {
  $overlay = Get-Content -LiteralPath $overlayPath -Raw -Encoding UTF8 | ConvertFrom-Json
  $e = Errors (New-Registry) $overlay
  Report 'real registry plus private overlay satisfies the contract' ($e -eq '') $e
}

$r = New-Registry; $r.deliveryPolicy | Add-Member -NotePropertyName reviewSubdirectory -NotePropertyValue 'Review'
Report 'a Review subdirectory policy is rejected' ((Errors $r) -match 'reviewSubdirectory is retired')

$r = New-Registry; $r.deliveryPolicy.reviewCandidatesLocation = 'library'
Report 'review candidates outside the job workspace are rejected' ((Errors $r) -match "reviewCandidatesLocation must be 'job-workspace'")

$r = New-Registry; $r.schemaVersion = 1
Report 'schemaVersion 1 is rejected' ((Errors $r) -match 'schemaVersion must be 2')

$r = New-Registry; (Find-Row $r 'abacare') | Add-Member -NotePropertyName reviewRoot -NotePropertyValue 'F:/My Drive/Videos/ABACare'
Report 'the retired reviewRoot field is rejected' ((Errors $r) -match 'abacare still uses the retired reviewRoot')

$r = New-Registry; (Find-Row $r 'abacare').libraryRoot = 'F:/My Drive/Videos/ABACare/Review'
Report 'a stage folder in a library root is rejected' ((Errors $r) -match "contains stage folder 'Review'")

$r = New-Registry; (Find-Row $r 'abacare').libraryRoot = 'F:/My Drive/Videos/ABACare/Parent Portal/Clips'
Report 'a library root deeper than two folders is rejected' ((Errors $r) -match 'deeper than 2 folders')

$r = New-Registry; (Find-Row $r 'abacare').libraryRoot = 'F:/My Drive/Videos/ABACare/Parent Portal'
Report 'a named collection one level down is accepted' ((Errors $r) -eq '') (Errors $r)

$r = New-Registry; (Find-Row $r 'abacare').libraryRoot = 'F:/My Drive/Videos/Gartner/ABACare'
Report 'a restricted folder is rejected' ((Errors $r) -match "excluded folder 'Gartner'")

$r = New-Registry; (Find-Row $r 'abacare').libraryRoot = 'F:/My Drive/Videos'
Report 'the library root itself is rejected' ((Errors $r) -match 'names the library root itself')

$r = New-Registry; (Find-Row $r 'abacare').libraryRoot = 'D:/Somewhere/ABACare'
Report 'a root outside the library is rejected' ((Errors $r) -match 'is not under F:/My Drive/Videos/')

$r = New-Registry; (Find-Row $r 'abacare').displayName = ''
Report 'a missing displayName is rejected' ((Errors $r) -match 'abacare has no displayName')

$r = New-Registry; (Find-Row $r 'abacare').repositoryUrl = 'C:/Repos/shmindmaster/abacare'
Report 'a non-GitHub repositoryUrl is rejected' ((Errors $r) -match 'is not a https://github.com')

$r = New-Registry; (Find-Row $r 'abacare').deliveryEligible = $false
Report 'a non-deliverable product row is rejected' ((Errors $r) -match 'must set deliveryEligible true')

$r = New-Registry; $r.referenceCollections[0].deliveryEligible = $true
Report 'a writable reference collection is rejected' ((Errors $r) -match 'reference collection research must set deliveryEligible false')

$r = New-Registry
$o = [pscustomobject]@{ products = @([pscustomobject]@{ productId = 'abacare'; displayName = 'ABACare'; aliases = @(); libraryRoot = 'F:/My Drive/Videos/ABACare'; deliveryEligible = $true; repositoryUrl = $null }) }
Report 'an overlay row repeating a public productId is rejected' ((Errors $r $o) -match 'repeats across the registry and overlay: abacare')

$o = [pscustomobject]@{ products = @(); collectionReferences = [pscustomobject]@{ collections = [pscustomobject]@{ nosuch = [pscustomobject]@{ driveFolderId = $null } } } }
Report 'overlay references to an unknown collection are rejected' ((Errors (New-Registry) $o) -match "unknown collection 'nosuch'")

$o = [pscustomobject]@{ products = @(); collectionReferences = [pscustomobject]@{ collections = [pscustomobject]@{ abacare = [pscustomobject]@{ driveFolderId = 'F:/My Drive' } } } }
Report 'a path in place of a Drive folder id is rejected' ((Errors (New-Registry) $o) -match "driveFolderId 'F:/My Drive' is not a Drive id")

Write-Host "RESULT: $passes passed, $failures failed"
exit $(if ($failures) { 1 } else { 0 })
