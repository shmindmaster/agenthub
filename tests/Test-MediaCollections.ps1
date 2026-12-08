#Requires -Version 5.1
<#
Behavior tests for the media collection contract (scripts/lib/MediaCollections.ps1): the real
registry (and the private overlay when present) satisfies it, and synthetic registries that bring back
Review stage folders, machine paths or restricted folder names in the public file, a missing display name,
a too-deep, too-wordy or restricted library folder, or a writable reference collection are rejected.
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


$r = New-Registry; $r.schemaVersion = 2
Report 'schemaVersion 2 is rejected' ((Errors $r) -match 'schemaVersion must be 3')
$r = New-Registry; (Find-Row $r 'example-health') | Add-Member -NotePropertyName reviewRoot -NotePropertyValue 'X:/Lib/Example Health'
Report 'the retired reviewRoot field is rejected' ((Errors $r) -match 'example-health uses the retired machine-path field reviewRoot')
$r = New-Registry; (Find-Row $r 'example-health') | Add-Member -NotePropertyName libraryRoot -NotePropertyValue 'X:/Lib/Example Health'
Report 'an absolute libraryRoot in a row is rejected' ((Errors $r) -match 'example-health uses the retired machine-path field libraryRoot')
$r = New-Registry; (Find-Row $r 'example-health') | Add-Member -NotePropertyName repositoryRoot -NotePropertyValue 'X:/Repos/example-health'
Report 'a local checkout path in a row is rejected' ((Errors $r) -match 'retired machine-path field repositoryRoot')
$r = New-Registry; $r.libraryPolicy | Add-Member -NotePropertyName currentRoot -NotePropertyValue 'X:/Lib'
Report 'a machine library root in the public registry is rejected' ((Errors $r) -match 'public libraryPolicy.currentRoot is machine-specific')
$r = New-Registry; $r | Add-Member -NotePropertyName excludedFolders -NotePropertyValue ([pscustomobject]@{ folders = @('Private') })
Report 'restricted folder names in the public registry are rejected' ((Errors $r) -match 'must not list excludedFolders')
$r = New-Registry; (Find-Row $r 'example-health').libraryFolder = 'X:/Lib/Example Health'
Report 'an absolute libraryFolder is rejected' ((Errors $r) -match 'is an absolute or machine path')
$r = New-Registry; (Find-Row $r 'example-health').libraryFolder = 'Example Health/Review'
Report 'a stage folder in a library folder is rejected' ((Errors $r) -match "contains stage folder 'Review'")
$r = New-Registry; (Find-Row $r 'example-health').libraryFolder = 'Example Health/Parent Portal/Clips'
Report 'a library folder deeper than two levels is rejected' ((Errors $r) -match 'deeper than 2 folders')
$r = New-Registry; (Find-Row $r 'example-health').libraryFolder = 'Example Health/Parent Portal'
Report 'a named collection one level down is accepted' ((Errors $r) -eq '') (Errors $r)
$r = New-Registry; (Find-Row $r 'example-health').libraryFolder = 'Example Health/Parent Portal Launch'
Report 'a folder longer than two words is rejected' ((Errors $r) -match "folder 'Parent Portal Launch' is longer than 2 words")
$r = New-Registry; (Find-Row $r 'example-health').libraryFolder = ''
Report 'a missing libraryFolder is rejected' ((Errors $r) -match 'example-health has no libraryFolder')
$r = New-Registry; (Find-Row $r 'example-health').displayName = ''
Report 'a missing displayName is rejected' ((Errors $r) -match 'example-health has no displayName')
$r = New-Registry; (Find-Row $r 'example-health').repositoryUrl = 'X:/Repos/example-health'
Report 'a non-GitHub repositoryUrl is rejected' ((Errors $r) -match 'is not a https://github.com')
$r = New-Registry; (Find-Row $r 'example-health').deliveryEligible = $false
Report 'a non-deliverable product row is rejected' ((Errors $r) -match 'must set deliveryEligible true')
$synth = [pscustomobject]@{ libraryPolicy = [pscustomobject]@{ currentRoot = 'X:/Lib' }; products = @(); excludedFolders = [pscustomobject]@{ folders = @('Restricted') }; referenceCollections = @([pscustomobject]@{ collectionId = 'ref'; libraryFolder = 'Reference'; deliveryEligible = $false }) }
$r = New-Registry; (Find-Row $r 'example-health').libraryFolder = 'Restricted/Example Health'
Report 'an overlay-restricted folder is rejected' ((Errors $r $synth) -match "excluded folder 'Restricted'")
$r = New-Registry; (Find-Row $r 'example-health').libraryFolder = 'Reference'
Report 'delivering into an overlay reference collection is rejected' ((Errors $r $synth) -match "browse-only reference collection 'Reference'")
$bad = [pscustomobject]@{ libraryPolicy = [pscustomobject]@{ currentRoot = 'X:/Lib' }; products = @(); referenceCollections = @([pscustomobject]@{ collectionId = 'ref'; libraryFolder = 'Reference'; deliveryEligible = $true }) }
Report 'a writable reference collection is rejected' ((Errors (New-Registry) $bad) -match 'reference collection ref must set deliveryEligible false')
$noExcluded = [pscustomobject]@{ libraryPolicy = [pscustomobject]@{ currentRoot = 'X:/Lib' }; products = @(); excludedFolders = $null }
Report 'an overlay without restricted folders is rejected' ((Errors (New-Registry) $noExcluded) -match 'excludedFolders.folders is missing or empty')
$noRoot = [pscustomobject]@{ products = @() }
Report 'an overlay without a library root is rejected' ((Errors (New-Registry) $noRoot) -match 'overlay libraryPolicy.currentRoot is missing')
$o = [pscustomobject]@{ libraryPolicy = [pscustomobject]@{ currentRoot = 'X:/Lib' }; products = @([pscustomobject]@{ productId = 'example-health'; displayName = 'Example Health LLC'; aliases = @(); libraryFolder = 'Example Health'; deliveryEligible = $true; repositoryUrl = $null }) }
Report 'an overlay row repeating a public productId is rejected' ((Errors (New-Registry) $o) -match 'repeats across the registry and overlay: example-health')
$o = [pscustomobject]@{ libraryPolicy = [pscustomobject]@{ currentRoot = 'X:/Lib' }; products = @(); collectionReferences = [pscustomobject]@{ collections = [pscustomobject]@{ nosuch = [pscustomobject]@{ driveFolderId = $null } } } }
Report 'overlay references to an unknown collection are rejected' ((Errors (New-Registry) $o) -match "unknown collection 'nosuch'")
$o = [pscustomobject]@{ libraryPolicy = [pscustomobject]@{ currentRoot = 'X:/Lib' }; products = @(); collectionReferences = [pscustomobject]@{ collections = [pscustomobject]@{ 'example-health' = [pscustomobject]@{ driveFolderId = 'X:/Lib' } } } }
Report 'a path in place of a Drive folder id is rejected' ((Errors (New-Registry) $o) -match "driveFolderId 'X:/Lib' is not a Drive id")
Write-Host "RESULT: $passes passed, $failures failed"
exit $(if ($failures) { 1 } else { 0 })
