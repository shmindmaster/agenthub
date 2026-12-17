#Requires -Version 5.1
<#
.SYNOPSIS
    Applies maintainer-specific registry rows from the private overlay.

Public registry files carry neutral, synthetic rows. A maintainer keeps their real
rows in the private overlay as privacy/<registry file name>, and the loaders merge
them over the public document:

  repo-standard.json     the overlay may replace fleetRoot, excluded and repos
  mobile-scope.json      overlay products are appended to products
  mcps.json              overlay mcpServers rows are merged by id; activationPolicy.pluginOnly
                         host entries are merged by host and key
  native-connectors.json overlay managedMarketplaces rows are merged by hostId + name;
                         hostExposures lists are unioned into each host's exposures,
                         onDemandLocalMcpIds into lifecyclePolicy.onDemandLocalMcpIds,
                         and maintainerSharedSkills.skills rows are merged by name
  inference-providers.json
                         the overlay may replace provider, models, legacyProviderIds and hostOverrides
                         (per-host provider id, display name and model list)

With no overlay (a stranger's clone, CI, AGENTHUB_OVERLAY=off) the public document
is returned unchanged. A listed property in an overlay row replaces the public
property of the same name.
#>

. (Join-Path $PSScriptRoot 'CapabilityGraph.ps1')

$script:AgentHubRegistryOverlayRules = @{
    'repo-standard.json'       = @{ Replace = @('fleetRoot', 'excluded', 'repos'); SupportedVersions = @(1, 2) }
    'mobile-scope.json'        = @{ Append = @{ Property = 'products'; Key = @('productId') }; SupportedVersions = @(1) }
    'mcps.json'                = @{ Merge = @{ Property = 'mcpServers'; Key = @('id') }; SupportedVersions = @(1, 2, 3, 4, 5, 6) }
    'native-connectors.json'   = @{ Merge = @{ Property = 'managedMarketplaces'; Key = @('hostId', 'name') }; SupportedVersions = @(1) }
    'inference-providers.json' = @{ Replace = @('provider', 'models', 'legacyProviderIds', 'hostOverrides'); SupportedVersions = @(1) }
}

function Get-AgentHubRegistryOverlayPath {
    param(
        [Parameter(Mandatory)][string]$RepositoryRoot,
        [Parameter(Mandatory)][string]$Name
    )
    $overlayRoot = Get-AgentHubOverlayRoot -RepositoryRoot $RepositoryRoot
    if (-not $overlayRoot) { return $null }
    $path = Join-Path $overlayRoot (Join-Path 'privacy' $Name)
    if (Test-Path -LiteralPath $path -PathType Leaf) { return $path }
    return $null
}

function Set-AgentHubRegistryProperty {
    param([Parameter(Mandatory)]$Target, [Parameter(Mandatory)][string]$Name, $Value)
    if ($Target.PSObject.Properties[$Name]) { $Target.$Name = $Value }
    else { $Target | Add-Member -NotePropertyName $Name -NotePropertyValue $Value }
}

function Merge-AgentHubRegistryOverlay {
    <#
    Returns $Document with the overlay rows for registry file $Name applied. The
    overlay file is read only when it exists. $Document is modified in place.
    #>
    param(
        [AllowNull()][Parameter(Mandatory)]$Document,
        [Parameter(Mandatory)][string]$Name,
        [Parameter(Mandatory)][string]$RepositoryRoot
    )
    if ($null -eq $Document) { return $Document }
    $rule = $script:AgentHubRegistryOverlayRules[$Name]
    if (-not $rule) { return $Document }
    if ($rule['SupportedVersions']) {
        Assert-AgentHubSchemaVersion -Document $Document -DocumentName $Name -SupportedVersions $rule['SupportedVersions'] -AllowMissing
    }
    $path = Get-AgentHubRegistryOverlayPath -RepositoryRoot $RepositoryRoot -Name $Name
    if (-not $path) { return $Document }
    $extra = Get-Content -LiteralPath $path -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($rule['SupportedVersions']) {
        Assert-AgentHubSchemaVersion -Document $extra -DocumentName $path -SupportedVersions $rule['SupportedVersions'] -AllowMissing
    }

    if ($rule['Replace']) {
        foreach ($property in $rule['Replace']) {
            if ($extra.PSObject.Properties[$property]) {
                Set-AgentHubRegistryProperty -Target $Document -Name $property -Value $extra.$property
            }
        }
    }
    if ($Name -eq 'native-connectors.json') {
        Merge-AgentHubConnectorExposures -Document $Document -Extra $extra
    }
    if ($Name -eq 'mcps.json' -and $extra.PSObject.Properties['activationPolicy']) {
        $overlayPolicy = $extra.activationPolicy
        if ($overlayPolicy.PSObject.Properties['pluginOnly'] -and $overlayPolicy.pluginOnly.PSObject.Properties['hosts']) {
            if (-not $Document.PSObject.Properties['activationPolicy']) {
                Set-AgentHubRegistryProperty -Target $Document -Name 'activationPolicy' -Value ([pscustomobject]@{})
            }
            if (-not $Document.activationPolicy.PSObject.Properties['pluginOnly']) {
                Set-AgentHubRegistryProperty -Target $Document.activationPolicy -Name 'pluginOnly' -Value ([pscustomobject]@{})
            }
            if (-not $Document.activationPolicy.pluginOnly.PSObject.Properties['hosts']) {
                Set-AgentHubRegistryProperty -Target $Document.activationPolicy.pluginOnly -Name 'hosts' -Value ([pscustomobject]@{})
            }
            $targetHosts = $Document.activationPolicy.pluginOnly.hosts
            foreach ($overlayHost in $overlayPolicy.pluginOnly.hosts.PSObject.Properties) {
                if (-not $targetHosts.PSObject.Properties[$overlayHost.Name]) {
                    Set-AgentHubRegistryProperty -Target $targetHosts -Name $overlayHost.Name -Value ([pscustomobject]@{})
                }
                $targetHost = $targetHosts.PSObject.Properties[$overlayHost.Name].Value
                foreach ($entry in $overlayHost.Value.PSObject.Properties) {
                    Set-AgentHubRegistryProperty -Target $targetHost -Name $entry.Name -Value $entry.Value
                }
            }
        }
    }
    $listRule = if ($rule['Append']) { $rule['Append'] } else { $rule['Merge'] }
    if ($listRule) {
        $property = [string]$listRule.Property
        $keys = @($listRule.Key)
        $rows = @(); if ($Document.PSObject.Properties[$property]) { $rows = @($Document.$property) }
        $incoming = @(); if ($extra.PSObject.Properties[$property]) { $incoming = @($extra.$property) }
        foreach ($row in $incoming) {
            $existing = @($rows | Where-Object {
                $candidate = $_
                -not ($keys | Where-Object { [string]$candidate.$_ -ne [string]$row.$_ })
            })
            if ($existing.Count -gt 0 -and $rule['Append']) {
                throw "Overlay $Name repeats $property row '$(($keys | ForEach-Object { $row.$_ }) -join '/')'; overlay rows must be new."
            }
            if ($existing.Count -gt 0) {
                foreach ($field in $row.PSObject.Properties) {
                    Set-AgentHubRegistryProperty -Target $existing[0] -Name $field.Name -Value $field.Value
                }
            } else {
                $rows += $row
            }
        }
        Set-AgentHubRegistryProperty -Target $Document -Name $property -Value @($rows)
    }
    return $Document
}

function Merge-AgentHubConnectorExposures {
    <#
    Unions overlay-owned MCP ids into native-connectors.json. The overlay file
    carries hostExposures rows of { hostId, <exposure mode>: [ids] } and an
    onDemandLocalMcpIds list; ids already present are not repeated.
    #>
    param([Parameter(Mandatory)]$Document, [Parameter(Mandatory)]$Extra)
    if ($Extra.PSObject.Properties['hostExposures']) {
        foreach ($row in @($Extra.hostExposures)) {
            $hostRow = @($Document.hosts | Where-Object { [string]$_.hostId -ceq [string]$row.hostId }) | Select-Object -First 1
            # A registry without this host (a synthetic fixture, a trimmed fork) has nothing to extend.
            if (-not $hostRow -or -not $hostRow.exposures) { continue }
            foreach ($mode in @('plugin-owned', 'native-connector', 'shared-gateway', 'local-only')) {
                if (-not $row.PSObject.Properties[$mode]) { continue }
                if (-not $hostRow.exposures.PSObject.Properties[$mode]) { continue }
                $merged = @($hostRow.exposures.$mode) + @($row.$mode | Where-Object { $_ -notin @($hostRow.exposures.$mode) })
                $hostRow.exposures.$mode = @($merged)
            }
        }
    }
    if ($Extra.PSObject.Properties['onDemandLocalMcpIds'] -and $Document.lifecyclePolicy -and $Document.lifecyclePolicy.PSObject.Properties['onDemandLocalMcpIds']) {
        $policy = $Document.lifecyclePolicy
        $merged = @($policy.onDemandLocalMcpIds) + @($Extra.onDemandLocalMcpIds | Where-Object { $_ -notin @($policy.onDemandLocalMcpIds) })
        $policy.onDemandLocalMcpIds = @($merged)
    }
    if ($Extra.PSObject.Properties['maintainerSharedSkills']) {
        if (-not $Document.PSObject.Properties['maintainerSharedSkills']) {
            Set-AgentHubRegistryProperty -Target $Document -Name 'maintainerSharedSkills' -Value ([pscustomobject]@{ skills = @() })
        }
        $targetBlock = $Document.maintainerSharedSkills
        if (-not $targetBlock.PSObject.Properties['skills']) {
            Set-AgentHubRegistryProperty -Target $targetBlock -Name 'skills' -Value @()
        }
        $rows = @($targetBlock.skills)
        foreach ($row in @($Extra.maintainerSharedSkills.skills)) {
            $name = [string]$row.name
            if ([string]::IsNullOrWhiteSpace($name)) {
                throw "Overlay native-connectors.json has a maintainerSharedSkills.skills row with no name."
            }
            $existing = @($rows | Where-Object { [string]$_.name -ceq $name } | Select-Object -First 1)
            if ($existing.Count -gt 0) {
                foreach ($field in $row.PSObject.Properties) {
                    Set-AgentHubRegistryProperty -Target $existing[0] -Name $field.Name -Value $field.Value
                }
            } else {
                $rows += $row
            }
        }
        $targetBlock.skills = @($rows)
    }
}

function Read-AgentHubRegistryDocument {
    param(
        [Parameter(Mandatory)][string]$RepositoryRoot,
        [Parameter(Mandatory)][string]$Name
    )
    $path = Join-Path (Join-Path $RepositoryRoot 'registry') $Name
    $document = Get-Content -LiteralPath $path -Raw -Encoding UTF8 | ConvertFrom-Json
    return Merge-AgentHubRegistryOverlay -Document $document -Name $Name -RepositoryRoot $RepositoryRoot
}
