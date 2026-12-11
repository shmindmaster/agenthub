#Requires -Version 5.1
<#
Public-repository privacy gate.

AgentHub is public. Owner-specific policy, career and job-pursuit material,
customer identifiers, personal contact details and secrets belong only in the
gitignored personal overlay (overlays/personal/). This test fails when such
material appears in a TRACKED file.

Two layers:
  1. Generic patterns that apply to any clone (CI, a public fork): career and
     job-pursuit policy markers, owner-confirmed claim tags, US phone numbers,
     non-example email addresses, credential-shaped strings, self-hosted
     inference hostnames, filtered-model naming, and a stricter
     check on the tracked policy files (no owner name, no personal paths).
  2. An overlay-held denylist, read ONLY when present:
       overlays/personal/privacy-denylist.txt
     One .NET regex per line; blank lines and lines starting with # are
     ignored. The denylist is private because naming a client or a pursuit in
     a tracked file would itself be the leak. With no overlay this layer prints
     one SKIP line and reports nothing else.

Run: pwsh -NoProfile -File tests/Test-PublicRepoPrivacy.ps1
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$repoRoot = [IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot))
. (Join-Path $PSScriptRoot 'lib\PrivateOverlay.ps1')

$failures = [Collections.Generic.List[string]]::new()
$reported = 0
function Report([string]$Name, [bool]$Passed, [string]$Detail) {
    $script:reported++
    if ($Passed) { Write-Host "PASS: $Name" -ForegroundColor Green }
    else { Write-Host "FAIL: $Name -- $Detail" -ForegroundColor Red; $script:failures.Add($Name) }
}

# --- tracked file list (git when available, directory walk otherwise) ------
function Get-TrackedFiles {
    $git = Get-Command git -ErrorAction SilentlyContinue
    if ($git -and (Test-Path -LiteralPath (Join-Path $repoRoot '.git'))) {
        $raw = & git -C $repoRoot ls-files -z 2>$null
        if ($LASTEXITCODE -eq 0 -and $raw) {
            return @(($raw -join '') -split "`0" | Where-Object { $_ })
        }
    }
    $skip = '^(\.git|node_modules|overlays[\\/]personal|\.repowise)([\\/]|$)'
    return @(Get-ChildItem -LiteralPath $repoRoot -Recurse -File -Force |
        ForEach-Object { $_.FullName.Substring($repoRoot.Length).TrimStart('\', '/') } |
        Where-Object { $_ -notmatch $skip })
}

$textExtensions = '\.(md|txt|json|jsonc|ya?ml|toml|ps1|psm1|mjs|cjs|js|ts|tsx|jsx|css|html|sh|cmd|bat|example|env|ini|cfg|csv|py|snippet)$'
$files = [Collections.Generic.List[object]]::new()
foreach ($relative in Get-TrackedFiles) {
    if ($relative -notmatch $textExtensions -and (Split-Path -Leaf $relative) -notmatch '^(LICENSE|\.gitignore|\.gitattributes|\.env\.example)$') { continue }
    $full = Join-Path $repoRoot $relative
    if (-not (Test-Path -LiteralPath $full -PathType Leaf)) { continue }
    if ((Get-Item -LiteralPath $full -Force).Length -gt 2MB) { continue }
    $files.Add([pscustomobject]@{ Relative = ($relative -replace '\\', '/'); Text = [IO.File]::ReadAllText($full) })
}
if ($files.Count -lt 50) { throw "Only $($files.Count) tracked text files were found under $repoRoot; the scan would be vacuous." }
$self = 'tests/Test-PublicRepoPrivacy.ps1'

function Find-Hits {
    param([string]$Pattern, [string[]]$ExemptFiles = @())
    $regex = [regex]::new($Pattern, [Text.RegularExpressions.RegexOptions]::IgnoreCase)
    $hits = foreach ($f in $files) {
        if ($f.Relative -eq $self -or $ExemptFiles -contains $f.Relative) { continue }
        if ($regex.IsMatch($f.Text)) { $f.Relative }
    }
    return @($hits)
}

# --- layer 1: generic patterns --------------------------------------------
$generic = @(
    @{ Name = 'no owner-confirmed claim tags'; Pattern = 'OWNER_CONFIRMED' }
    @{ Name = 'no career or job-pursuit policy sections'; Pattern = '^#{1,4}\s*(Career (positioning|representation|production)|Role-specific positioning|Opportunity evidence|Portfolio materials)\b' }
    @{ Name = 'no job-posting or requisition identifiers tied to a pursuit'; Pattern = '(?i)\b(requisition|req(uisition)?\s*#|JD\s*#|job\s*id)\s*[:#]?\s*\d{5,}' }
    @{ Name = 'no US phone numbers'; Pattern = '(?<![\d.,-])(\+1[ .-]?)?(\(\d{3}\)[ .-]?\d{3}[ .-]\d{4}|\d{3}[.-]\d{3}[.-]\d{4})(?![\d-])' }
    # Trailing \b(?!:) excludes SSH remotes (git@github.com:org/repo.git): after
    # the TLD, \b matches before ':', which made names like vendor-factory.yml false hits.
    @{ Name = 'no non-example email addresses'; Pattern = '(?<![\w.-])[A-Za-z0-9._%+-]+@(?!example\.(com|org|net|test|invalid)\b|users\.noreply\.github\.com\b|noreply\.)(?:[A-Za-z0-9-]+\.)+(?!(md|json|js|mjs|cjs|ts|ps1|ya?ml|txt|exe|dll)\b)[A-Za-z]{2,}\b(?!:)'
       # doctor's secret-leak tests need user@host URL fixtures (db.internal,
       # github.com) to prove the credentials in them are redacted.
       ExemptFiles = @('test/doctor/secret-leaks.test.mjs', 'test/doctor/never-leaks.test.mjs') }
    @{ Name = 'no credential-shaped strings'; Pattern = '(sk-[A-Za-z0-9_-]{24,}|ghp_[A-Za-z0-9]{24,}|github_pat_[A-Za-z0-9_]{24,}|AKIA[0-9A-Z]{16}|xox[bpa]-[0-9A-Za-z-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)'
       # The repo's own secret-scanner test must carry a synthetic credential-shaped
       # fixture to scan for; its assertions verify the value never leaks into the
       # report. Exempt that one file, not the pattern.
       ExemptFiles = @('packages/product/skills/engineer/scripts/scan-repo.test.mjs') }
    # A deployment's own hostname and model choices belong in the private overlay.
    # The classes keep these patterns from matching their own source in a plain grep.
    @{ Name = 'no self-hosted inference hostnames'; Pattern = '//inference\.(?!example\.)(?:[a-z0-9-]+\.)+[a-z]{2,}' }
    @{ Name = 'no filtered-model variant names'; Pattern = 'un[c]ensored|abliterat[e]d|here[t]ic|-un[c]-q\d' }
)
foreach ($rule in $generic) {
    $hits = Find-Hits -Pattern $rule.Pattern -ExemptFiles @($rule.ExemptFiles)
    Report "tracked files: $($rule.Name)" ($hits.Count -eq 0) "found in: $($hits -join ', ')"
}

# The tracked policy files are the highest-risk surface: they are compiled
# verbatim into every host and carry no owner identity or personal paths.
# Generic vendor env var names (OPENAI_API_KEY, etc.) are explicitly allowed;
# owner-specific identifiers are enforced via the private overlay denylist.
$policyFiles = @('global-agent-policy.md', 'policy-core.md')
$policyPattern = 'OneDrive|[A-Z]:\\Users\\|[A-Z]:\\Local-AI|[A-Z]:\\Repos\\|\bOwner voice\b|PRIVATE_OWNER_MARKER'
$policyHits = @()
foreach ($name in $policyFiles) {
    $match = $files | Where-Object { $_.Relative -eq $name }
    if (-not $match) { $policyHits += "$name (missing)"; continue }
    if ($match.Text -match $policyPattern) { $policyHits += "$name ($($Matches[0]))" }
}
Report 'tracked policy files carry no owner identity, personal paths, or owner-voice rules' ($policyHits.Count -eq 0) "found in: $($policyHits -join ', ')"

# Anti-vacuous synthetic self-tests: prove the privacy gate rejects synthetic
# private markers while allowing generic vendor environment variable names and
# example-domain fixtures.
$syntheticRejectCases = @(
    @{ Label = 'synthetic owner-confirmed tag'; Text = 'claim: OWNER_CONFIRMED'; Pattern = $generic[0].Pattern }
    @{ Label = 'synthetic non-example email'; Text = 'contact: alice@contoso-private.io'; Pattern = $generic[4].Pattern }
    @{ Label = 'synthetic US phone'; Text = 'call 555-867-5309 for details'; Pattern = $generic[3].Pattern }
    @{ Label = 'synthetic credential token'; Text = ('token: ' + 'sk-' + 'SyntheticFixtureSecret1234567890abcd'); Pattern = $generic[5].Pattern }
    @{ Label = 'synthetic personal path in policy'; Text = 'path: C:\Users\SyntheticUser\docs'; Pattern = $policyPattern }
    @{ Label = 'synthetic inference hostname'; Text = 'url: https://inference.internal-tenant.org/v1'; Pattern = $generic[6].Pattern }
)
$missedSynthetic = @()
foreach ($case in $syntheticRejectCases) {
    if (-not [regex]::IsMatch($case.Text, $case.Pattern, [Text.RegularExpressions.RegexOptions]::IgnoreCase)) {
        $missedSynthetic += $case.Label
    }
}
Report 'synthetic self-test: privacy gate rejects synthetic private markers' ($missedSynthetic.Count -eq 0) "missed: $($missedSynthetic -join ', ')"

$allowedGenericText = "Use OPENAI_API_KEY, ANTHROPIC_API_KEY, EXA_API_KEY, `${env:OPENAI_API_KEY}, and user@example.com for public synthetic tests."
$falsePositiveRules = @()
foreach ($rule in $generic) {
    if ([regex]::IsMatch($allowedGenericText, $rule.Pattern, [Text.RegularExpressions.RegexOptions]::IgnoreCase)) {
        $falsePositiveRules += $rule.Name
    }
}
if ($allowedGenericText -match $policyPattern) { $falsePositiveRules += 'policyPattern' }
Report 'synthetic self-test: generic vendor env var names and example emails are allowed' ($falsePositiveRules.Count -eq 0) "false positives: $($falsePositiveRules -join ', ')"

# Stranger-facing prose must read as a product, not as a maintainer's private
# operations log: no dated maintainer-direction tags and no internal tracker IDs.
# No file is exempt: operator runbooks live in the private overlay.
$strangerFacing = '^(README\.md|AGENTS\.md|CONTRIBUTING\.md|global-agent-policy\.md|policy-core\.md|docs/.+\.md)$'
$strangerRules = @(
    @{ Name = 'no dated owner-direction tags'; Pattern = '(?i)owner\s+direction' }
    @{ Name = 'no internal tracker IDs'; Pattern = '\b(SH|CORE)-\d{2,}\b' }
)
foreach ($rule in $strangerRules) {
    $regex = [regex]::new($rule.Pattern)
    $hits = foreach ($f in $files) {
        if ($f.Relative -notmatch $strangerFacing) { continue }
        if ($regex.IsMatch($f.Text)) { $f.Relative }
    }
    Report "stranger-facing files: $($rule.Name)" (@($hits).Count -eq 0) "found in: $(@($hits) -join ', ')"
}

# --- layer 2: overlay-held denylist ---------------------------------------
$overlay = Resolve-AgentHubTestOverlay -RepositoryRoot $repoRoot
$denylistPath = if ($overlay.Root) { Join-Path $overlay.Root 'privacy-denylist.txt' } else { $null }
$denylistSource = $null
if ($denylistPath -and (Test-Path -LiteralPath $denylistPath -PathType Leaf)) {
    $patterns = @([IO.File]::ReadAllLines($denylistPath) | ForEach-Object { $_.Trim() } | Where-Object { $_ -and -not $_.StartsWith('#') })
    $denylistSource = 'overlay denylist'
} elseif (-not [string]::IsNullOrWhiteSpace($env:AGENTHUB_PRIVACY_DENYLIST)) {
    # CI never has the overlay (it is gitignored), so the same patterns arrive as
    # a repository secret: newline or semicolon separated. The names stay out of
    # git, and the layer is still enforced where a leak would actually ship from.
    $patterns = @($env:AGENTHUB_PRIVACY_DENYLIST -split "(?:`r?`n|;)" | ForEach-Object { $_.Trim() } | Where-Object { $_ -and -not $_.StartsWith('#') })
    $denylistSource = 'AGENTHUB_PRIVACY_DENYLIST secret'
}
if ($denylistSource -and $patterns.Count -eq 0) {
    # A comment-only or blank secret yields no patterns. Passing here reports
    # green from a layer that asserted nothing, so say what happened and fail.
    Report "tracked files: the $denylistSource is set but yields no patterns" $false "empty denylist: a comment-only or blank value cannot enforce anything"
} elseif ($denylistSource) {
    $bad = foreach ($p in $patterns) { Find-Hits -Pattern $p | ForEach-Object { "$_ [denylist entry $([array]::IndexOf($patterns, $p) + 1)]" } }
    Report "tracked files: none of the $($patterns.Count) $denylistSource patterns match" (@($bad).Count -eq 0) "found in: $(@($bad) -join ', ')"
} else {
    Write-Host "SKIP: overlay denylist layer -- no privacy-denylist.txt and no AGENTHUB_PRIVACY_DENYLIST ($(if ($overlay.Root) { $overlay.Root } else { $overlay.Reason }))"
}

Write-Host "SCOPE: $($files.Count) tracked text files scanned"
if ($failures.Count -gt 0) {
    Write-Host "RESULT: $($failures.Count) failed, $($reported - $failures.Count) passed" -ForegroundColor Red
    exit 1
}
Write-Host "RESULT: $reported passed, 0 failed" -ForegroundColor Green
exit 0
