#Requires -Version 5.1
<#
.SYNOPSIS
    Validates the media collection contract in registry/product-video-delivery.json plus the private overlay.
Review candidates live in the job workspace, never as Review/<candidateId> stage folders inside the delivered
library. Public rows name a collection folder relative to the library root; the root itself, restricted
folders, reference collections, personal collections and provider ids are machine- or owner-specific and
live only in the private overlay (privacy/product-video-delivery.json).
#>
function Get-MediaFolderWordCount([string]$Name) {
    @($Name -split '\s+' | Where-Object { $_ -and $_ -ne '-' }).Count
}
function Test-MediaCollectionRegistry {
    param(
        [Parameter(Mandatory)] $Delivery,
        $Overlay
    )
    $errors = [Collections.Generic.List[string]]::new()
    if ([int]$Delivery.schemaVersion -lt 3) { $errors.Add("product video delivery registry schemaVersion must be 3 or later (is '$($Delivery.schemaVersion)')") }
    if ([string]$Delivery.deliveryPolicy.reviewCandidatesLocation -ne 'job-workspace') { $errors.Add("deliveryPolicy.reviewCandidatesLocation must be 'job-workspace'; review candidates never live in the delivered library") }
    if ($Delivery.deliveryPolicy -and $null -ne $Delivery.deliveryPolicy.PSObject.Properties['reviewSubdirectory']) { $errors.Add('deliveryPolicy.reviewSubdirectory is retired: it created Review stage folders inside the delivered library') }
    foreach ($machineKey in 'currentRoot', 'targetRoot') {
        if ($Delivery.libraryPolicy -and $null -ne $Delivery.libraryPolicy.PSObject.Properties[$machineKey]) { $errors.Add("public libraryPolicy.$machineKey is machine-specific; record it in the private overlay") }
    }
    foreach ($privateKey in 'excludedFolders') {
        if ($null -ne $Delivery.PSObject.Properties[$privateKey]) { $errors.Add("public registry must not list $privateKey; restricted folder names live in the private overlay") }
    }
    $maxDepth = [int]$Delivery.libraryPolicy.maxFolderDepthBelowRoot
    if ($maxDepth -lt 1) { $errors.Add('libraryPolicy.maxFolderDepthBelowRoot must be at least 1'); $maxDepth = 2 }
    $maxWords = [int]$Delivery.libraryPolicy.maxFolderNameWords
    if ($maxWords -lt 1) { $errors.Add('libraryPolicy.maxFolderNameWords must be at least 1'); $maxWords = 2 }
    $forbiddenNames = @($Delivery.libraryPolicy.forbiddenFolderNames | Where-Object { $_ })
    if ($forbiddenNames.Count -eq 0) { $errors.Add('libraryPolicy.forbiddenFolderNames is missing or empty') }
    $excludedFolders = @()
    if ($Overlay) {
        $excludedFolders = @($Overlay.excludedFolders.folders | Where-Object { $_ })
        if ($excludedFolders.Count -eq 0) { $errors.Add('overlay excludedFolders.folders is missing or empty; restricted folders would be unprotected') }
    }
    $referenceFolders = @()
    $references = @(@($Delivery.referenceCollections) | Where-Object { $null -ne $_ })
    if ($Overlay) { $references += @(@($Overlay.referenceCollections) | Where-Object { $null -ne $_ }) }
    foreach ($ref in $references) {
        if ($ref.deliveryEligible -ne $false) { $errors.Add("reference collection $($ref.collectionId) must set deliveryEligible false") }
        $referenceFolders += ([string]$ref.libraryFolder -replace '\\', '/').Trim('/')
    }
    if ($Overlay) {
        $root = [string]$Overlay.libraryPolicy.currentRoot
        if ([string]::IsNullOrWhiteSpace($root)) { $errors.Add('overlay libraryPolicy.currentRoot is missing') }
    }
    $rows = @(@($Delivery.products) | Where-Object { $null -ne $_ } | ForEach-Object { [pscustomobject]@{ Row = $_; Source = 'registry' } })
    if ($Overlay) { $rows += @(@($Overlay.products) | Where-Object { $null -ne $_ } | ForEach-Object { [pscustomobject]@{ Row = $_; Source = 'overlay' } }) }
    $dup = @($rows | ForEach-Object { [string]$_.Row.productId } | Group-Object | Where-Object Count -gt 1 | ForEach-Object Name)
    if ($dup.Count) { $errors.Add("collection productId repeats across the registry and overlay: $($dup -join ', ')") }
    foreach ($entry in $rows) {
        $product = $entry.Row
        $label = "$($entry.Source) collection $($product.productId)"
        foreach ($retired in 'reviewRoot', 'libraryRoot', 'repositoryRoot') {
            if ($null -ne $product.PSObject.Properties[$retired]) { $errors.Add("$label uses the retired machine-path field $retired; use libraryFolder relative to the library root") }
        }
        if ([string]::IsNullOrWhiteSpace([string]$product.displayName)) { $errors.Add("$label has no displayName") }
        $aliasProp = $product.PSObject.Properties['aliases']
        if ($null -eq $aliasProp -or ($null -ne $aliasProp.Value -and $aliasProp.Value -isnot [array])) { $errors.Add("$label aliases must be an array") }
        if ($product.deliveryEligible -ne $true) { $errors.Add("$label must set deliveryEligible true; browse-only collections belong in referenceCollections") }
        $url = $product.repositoryUrl
        if ($null -ne $url -and [string]$url -notmatch '^https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$') { $errors.Add("$label repositoryUrl '$url' is not a https://github.com/<owner>/<repo> URL") }
        $folder = ([string]$product.libraryFolder -replace '\\', '/').Trim('/')
        if ([string]::IsNullOrWhiteSpace($folder)) { $errors.Add("$label has no libraryFolder"); continue }
        if ($folder -match '^[A-Za-z]:|^/|^~|%') { $errors.Add("$label libraryFolder '$folder' is an absolute or machine path; record it relative to the library root"); continue }
        $segments = @($folder.Split('/') | Where-Object { $_ })
        # The first segment decides restriction: 'Restricted' and 'Restricted/Client' both sit in the restricted tree.
        $excludedHit = @($excludedFolders | Where-Object { [string]::Equals(([string]$_).Trim('/'), $segments[0], [StringComparison]::OrdinalIgnoreCase) })
        $referenceHit = @($referenceFolders | Where-Object { [string]::Equals($folder, $_, [StringComparison]::OrdinalIgnoreCase) -or $folder.StartsWith("$_/", [StringComparison]::OrdinalIgnoreCase) })
        $stageHit = @($segments | Where-Object { $seg = $_; @($forbiddenNames | Where-Object { [string]::Equals([string]$_, $seg, [StringComparison]::OrdinalIgnoreCase) }).Count -gt 0 })
        $wordyHit = @($segments | Where-Object { (Get-MediaFolderWordCount $_) -gt $maxWords })
        if ($excludedHit.Count) { $errors.Add("$label delivers into excluded folder '$($excludedHit[0])' ($folder)") }
        elseif ($referenceHit.Count) { $errors.Add("$label delivers into browse-only reference collection '$($referenceHit[0])'") }
        elseif ($stageHit.Count) { $errors.Add("$label libraryFolder '$folder' contains stage folder '$($stageHit[0])'") }
        elseif ($segments.Count -gt $maxDepth) { $errors.Add("$label libraryFolder '$folder' is deeper than $maxDepth folders below the library root") }
        elseif ($wordyHit.Count) { $errors.Add("$label folder '$($wordyHit[0])' is longer than $maxWords words") }
    }
    if ($Overlay -and $Overlay.collectionReferences) {
        $known = @($rows | ForEach-Object { [string]$_.Row.productId }) + @($references | ForEach-Object { [string]$_.collectionId })
        foreach ($ref in @($Overlay.collectionReferences.collections.PSObject.Properties)) {
            if ($ref.Name -notin $known) { $errors.Add("overlay collectionReferences names unknown collection '$($ref.Name)'") }
            $folderId = $ref.Value.driveFolderId
            if ($null -ne $folderId -and [string]$folderId -notmatch '^[A-Za-z0-9_-]{10,}$') { $errors.Add("overlay collection $($ref.Name) driveFolderId '$folderId' is not a Drive id") }
        }
    }
    return $errors.ToArray()
}
