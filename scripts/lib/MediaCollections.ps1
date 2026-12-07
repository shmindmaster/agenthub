#Requires -Version 5.1
<#
.SYNOPSIS
    Validates the media collection contract in registry/product-video-delivery.json.

Review candidates live in the job workspace, never as Review/<candidateId> stage folders
inside the delivered library. Every collection names its library root, official spelling
and portable repository identity. Drive folder ids and OneDrive source roots stay in the
private overlay (privacy/product-video-delivery.json collectionReferences).
#>

function Test-MediaCollectionRegistry {
    param(
        [Parameter(Mandatory)] $Delivery,
        $Overlay
    )
    $errors = [Collections.Generic.List[string]]::new()
    if ([int]$Delivery.schemaVersion -lt 2) { $errors.Add("product video delivery registry schemaVersion must be 2 or later (is '$($Delivery.schemaVersion)')") }
    if ([string]$Delivery.deliveryPolicy.reviewCandidatesLocation -ne 'job-workspace') { $errors.Add("deliveryPolicy.reviewCandidatesLocation must be 'job-workspace'; review candidates never live in the delivered library") }
    if ($Delivery.deliveryPolicy -and $null -ne $Delivery.deliveryPolicy.PSObject.Properties['reviewSubdirectory']) { $errors.Add('deliveryPolicy.reviewSubdirectory is retired: it created Review stage folders inside the delivered library') }

    $libraryRoot = ([string]$Delivery.libraryPolicy.currentRoot -replace '\\', '/').TrimEnd('/')
    if ([string]::IsNullOrWhiteSpace($libraryRoot)) { $errors.Add('libraryPolicy.currentRoot is missing'); $libraryRoot = 'F:/My Drive/Videos' }
    $maxDepth = [int]$Delivery.libraryPolicy.maxFolderDepthBelowRoot
    if ($maxDepth -lt 1) { $errors.Add('libraryPolicy.maxFolderDepthBelowRoot must be at least 1'); $maxDepth = 2 }
    $forbiddenNames = @($Delivery.libraryPolicy.forbiddenFolderNames | Where-Object { $_ })
    if ($forbiddenNames.Count -eq 0) { $errors.Add('libraryPolicy.forbiddenFolderNames is missing or empty') }
    $excludedFolders = @($Delivery.excludedFolders.folders | Where-Object { $_ })

    $referenceRoots = @()
    foreach ($ref in @($Delivery.referenceCollections | Where-Object { $null -ne $_ })) {
        if ($ref.deliveryEligible -ne $false) { $errors.Add("reference collection $($ref.collectionId) must set deliveryEligible false") }
        $referenceRoots += ([string]$ref.libraryRoot -replace '\\', '/').TrimEnd('/')
    }

    $rows = @(@($Delivery.products) | Where-Object { $null -ne $_ } | ForEach-Object { [pscustomobject]@{ Row = $_; Source = 'registry' } })
    if ($Overlay) { $rows += @(@($Overlay.products) | Where-Object { $null -ne $_ } | ForEach-Object { [pscustomobject]@{ Row = $_; Source = 'overlay' } }) }
    $dup = @($rows | ForEach-Object { [string]$_.Row.productId } | Group-Object | Where-Object Count -gt 1 | ForEach-Object Name)
    if ($dup.Count) { $errors.Add("collection productId repeats across the registry and overlay: $($dup -join ', ')") }

    foreach ($entry in $rows) {
        $product = $entry.Row
        $label = "$($entry.Source) collection $($product.productId)"
        if ($null -ne $product.PSObject.Properties['reviewRoot']) { $errors.Add("$label still uses the retired reviewRoot field; rename it libraryRoot") }
        if ([string]::IsNullOrWhiteSpace([string]$product.displayName)) { $errors.Add("$label has no displayName") }
        $aliasProp = $product.PSObject.Properties['aliases']
        if ($null -eq $aliasProp -or ($null -ne $aliasProp.Value -and $aliasProp.Value -isnot [array])) { $errors.Add("$label aliases must be an array") }
        if ($product.deliveryEligible -ne $true) { $errors.Add("$label must set deliveryEligible true; browse-only collections belong in referenceCollections") }
        $url = $product.repositoryUrl
        if ($null -ne $url -and [string]$url -notmatch '^https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$') { $errors.Add("$label repositoryUrl '$url' is not a https://github.com/<owner>/<repo> URL") }

        $root = ([string]$product.libraryRoot -replace '\\', '/').TrimEnd('/')
        if ([string]::Equals($root, $libraryRoot, [StringComparison]::OrdinalIgnoreCase)) { $errors.Add("$label libraryRoot '$root' names the library root itself, not a collection folder"); continue }
        if (-not $root.StartsWith("$libraryRoot/", [StringComparison]::OrdinalIgnoreCase)) { $errors.Add("$label libraryRoot '$root' is not under $libraryRoot/"); continue }
        $segments = @($root.Substring($libraryRoot.Length + 1).Split('/') | Where-Object { $_ })
        if ($segments.Count -eq 0) { $errors.Add("$label libraryRoot '$root' names the library root itself, not a collection folder"); continue }
        # The first segment decides restriction: 'Gartner', 'Gartner/' and 'Gartner/Client' all sit in the restricted tree.
        $excludedHit = @($excludedFolders | Where-Object { [string]::Equals(([string]$_).Trim('/'), $segments[0], [StringComparison]::OrdinalIgnoreCase) })
        $referenceHit = @($referenceRoots | Where-Object { [string]::Equals($root, $_, [StringComparison]::OrdinalIgnoreCase) -or $root.StartsWith("$_/", [StringComparison]::OrdinalIgnoreCase) })
        $stageHit = @($segments | Where-Object { $seg = $_; @($forbiddenNames | Where-Object { [string]::Equals([string]$_, $seg, [StringComparison]::OrdinalIgnoreCase) }).Count -gt 0 })
        if ($excludedHit.Count) { $errors.Add("$label delivers into excluded folder '$($excludedHit[0])' ($root)") }
        elseif ($referenceHit.Count) { $errors.Add("$label delivers into browse-only reference collection '$($referenceHit[0])'") }
        elseif ($stageHit.Count) { $errors.Add("$label libraryRoot '$root' contains stage folder '$($stageHit[0])'") }
        elseif ($segments.Count -gt $maxDepth) { $errors.Add("$label libraryRoot '$root' is deeper than $maxDepth folders below $libraryRoot") }
    }

    if ($Overlay -and $Overlay.collectionReferences) {
        $known = @($rows | ForEach-Object { [string]$_.Row.productId })
        foreach ($ref in @($Overlay.collectionReferences.collections.PSObject.Properties)) {
            if ($ref.Name -notin $known) { $errors.Add("overlay collectionReferences names unknown collection '$($ref.Name)'") }
            $folderId = $ref.Value.driveFolderId
            if ($null -ne $folderId -and [string]$folderId -notmatch '^[A-Za-z0-9_-]{10,}$') { $errors.Add("overlay collection $($ref.Name) driveFolderId '$folderId' is not a Drive id") }
        }
    }
    return $errors.ToArray()
}
