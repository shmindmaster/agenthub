Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

<#
Set-AgentStandard.py applies one default/escalation standard to every coding host's config.

Covers, all against synthetic fixture homes and synthetic overlays (never a real home or overlay):
- the public registry skeleton: valid, no rows, nothing personal;
- placeholder mode (no overlay) and every refusal of a malformed overlay, registry row or token;
- json: set (nested, '*', templates, literal ${ENV} text, onlyIfPresent), delete, prune (dict by key,
  nested dict, list by field, stripPrefix, matchPrefix), upsert (list replace/append, dict entry), edit-items (where equals/prefix, set, delete);
- toml: set, insert (a dict as its own [a.b] table when the parent has no header), delete, prune-tables with quoted names and sub-tables, byte-exact output;
- jsonc: plain, comment refusal, allowCommentLoss; yaml (needs PyYAML, skipped with a note when it is missing): scalar set/insert, mappings as block style, delete, prune, upsert, refusals;
- BOM, CRLF, trailing-newline preservation, no-op leaves bytes identical, atomic writes without backups;
- audit vs --apply vs --check, idempotent second apply, --only, overlay-supplied rows;
- deleteFiles: audit listing, removal, refusal outside the home, junction and symlink safety;
- ladder validation against a sibling inference-providers.json;
- secrecy: a secret-looking key's value never reaches the output.
#>

$repoRoot = Split-Path -Parent $PSScriptRoot
$script:passed = 0
$script:failed = @()
function Assert-True([bool]$Condition, [string]$Message) {
    if ($Condition) { $script:passed++ } else { $script:failed += $Message }
}
function Show([string]$Text) { return ($Text -replace "`r", '\r' -replace "`n", '\n') }
function Assert-Equal([string]$Actual, [string]$Expected, [string]$Message) {
    if ($Actual -ceq $Expected) { $script:passed++ }
    else { $script:failed += "$Message`n    expected: $(Show $Expected)`n    actual:   $(Show $Actual)" }
}
function LF([string]$Text) { return $Text.Replace("`r`n", "`n") }   # here-strings take the checkout's line endings
function LFN([string]$Text) { return (LF $Text) + "`n" }            # and carry no final newline, so add one

$engine = Join-Path $repoRoot 'scripts/Set-AgentStandard.py'
$registryPath = Join-Path $repoRoot 'registry/agent-standard.json'
$utf8 = [Text.UTF8Encoding]::new($false)

function Write-Bytes([string]$Path, [string]$Text, [bool]$Bom = $false) {
    New-Item -ItemType Directory -Path (Split-Path -Parent $Path) -Force | Out-Null
    $bytes = $utf8.GetBytes($Text)
    if ($Bom) { $bytes = [byte[]](0xEF, 0xBB, 0xBF) + $bytes }
    [IO.File]::WriteAllBytes($Path, $bytes)
}
function Read-Raw([string]$Path) {
    $bytes = [IO.File]::ReadAllBytes($Path)
    $skip = 0
    if ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF) { $skip = 3 }
    return $utf8.GetString($bytes, $skip, $bytes.Length - $skip)
}
function Test-HasBom([string]$Path) {
    $bytes = [IO.File]::ReadAllBytes($Path)
    return ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF)
}
function Get-Sha([string]$Path) { return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash }

$script:allOutput = [Collections.Generic.List[string]]::new()
function Invoke-Std([string[]]$StdArgs) {
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $lines = @(& python -I $engine @StdArgs 2>&1 | ForEach-Object { "$_" })
        $code = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $previous
    }
    foreach ($line in $lines) { $script:allOutput.Add($line) }
    return [pscustomobject]@{ Exit = $code; Lines = $lines; Text = ($lines -join "`n") }
}

function New-RegistryFile([string]$Path, $Settings, $Delete = @()) {
    $document = [ordered]@{ schemaVersion = 1; settings = @($Settings); deleteFiles = @($Delete) }
    Write-Bytes $Path (ConvertTo-Json $document -Depth 12)
}
function New-OverlayFile([string]$Path, [hashtable]$Extra = @{}) {
    $document = [ordered]@{
        schemaVersion = 1
        provider = 'fx-prov'
        ladder = [ordered]@{ default = 'fx-default'; codingEconomy = 'fx-econ'; escalate = 'fx-big' }
        retiredModels = @('old-model', 'qwen4-max')
        retiredProviders = @('dead-prov')
    }
    foreach ($name in $Extra.Keys) { $document[$name] = $Extra[$name] }
    Write-Bytes $Path (ConvertTo-Json $document -Depth 12)
}

$savedOverlayEnv = $env:AGENTHUB_OVERLAY
$env:AGENTHUB_OVERLAY = 'off'   # a run can never find a real overlay; every overlay is named with --overlay-file
$root = Join-Path ([IO.Path]::GetTempPath()) "agent-standard-$([guid]::NewGuid().ToString('N'))"
$fx = Join-Path $root 'home'
$outside = Join-Path $root 'outside'
New-Item -ItemType Directory -Path $fx, $outside | Out-Null
$overlay = Join-Path $root 'overlay/agent-standard.json'
New-OverlayFile $overlay
$links = [Collections.Generic.List[string]]::new()
$secret = 'FAKE-SECRET-1234'

try {
    # --- the public skeleton --------------------------------------------------------------------
    $skeleton = Get-Content -LiteralPath $registryPath -Raw -Encoding utf8 | ConvertFrom-Json
    Assert-True ($skeleton.schemaVersion -eq 1) 'registry/agent-standard.json schemaVersion must be 1'
    # Public rows are neutral efficiency rows: each says why, and none uses a ladder or provider token.
    $publicRows = @($skeleton.settings) + @($skeleton.deleteFiles)
    Assert-True (@($publicRows | Where-Object { [string]::IsNullOrWhiteSpace($_.why) }).Count -eq 0) 'every public row must carry a why'
    Assert-True (-not ((ConvertTo-Json $publicRows -Depth 8) -match '\{(provider|ladder\.)')) 'public rows must not use provider or ladder tokens; those belong in the overlay'
    Assert-True (-not [string]::IsNullOrWhiteSpace($skeleton.formats) -and -not [string]::IsNullOrWhiteSpace($skeleton.rule)) 'the skeleton must document its rule and formats'
    $skeletonText = Get-Content -LiteralPath $registryPath -Raw -Encoding utf8
    Assert-True ($skeletonText -notmatch '(?i)[A-Z]:[\\/]|OneDrive|gpt-|claude-|qwen|kimi|glm') 'the public skeleton must stay neutral (no personal paths or model names)'

    $placeholder = Invoke-Std @('--home', $fx)
    Assert-True ($placeholder.Exit -eq 0) "placeholder mode should exit 0: $($placeholder.Text)"
    Assert-Equal $placeholder.Text 'agent-standard: no overlay standard (public tree only); nothing to apply' 'placeholder mode message'
    $withSkeleton = Invoke-Std @('--home', $fx, '--overlay-file', $overlay)
    Assert-True ($withSkeleton.Exit -eq 0 -and $withSkeleton.Text -match 'files written=0') "the skeleton with an overlay should do nothing: $($withSkeleton.Text)"
    $missingOverlay = Invoke-Std @('--home', $fx, '--overlay-file', (Join-Path $root 'nope.json'))
    Assert-True ($missingOverlay.Exit -eq 2) 'an overlay file named but missing is a usage error, not a placeholder'
    $both = Invoke-Std @('--home', $fx, '--overlay-file', $overlay, '--apply', '--check')
    Assert-True ($both.Exit -eq 2) '--apply with --check must be refused'

    # --- json ---------------------------------------------------------------------------------
    $jsonFile = Join-Path $fx '.fx/a.json'
    $jsonIn = LFN @'
{
  "apiKey": "FAKE-SECRET-1234",
  "model": "old-default",
  "legacy": "x",
  "temp": 1,
  "provider": {
    "dead-prov": { "name": "x", "options": { "note": "n" } },
    "live": { "name": "live", "models": { "old-model": { "limit": 1 }, "keep-model": { "limit": 2 } }, "enabled": false },
    "live2": { "name": "live2", "models": { "keep-model": { "limit": 3 } }, "enabled": true }
  },
  "list": [ { "id": "old-model", "n": 1 }, { "id": "keep", "n": 2 }, "old-model", "plain" ],
  "stuff": [ "qwen4-max-x" ],
  "factory": [ { "model": "custom:qwen4-max", "k": 1 }, { "model": "custom:keep", "k": 2 } ],
  "servers": [ { "id": "s1", "url": "old" }, { "id": "s2", "url": "keep" } ]
}
'@
    Write-Bytes $jsonFile $jsonIn
    $jsonRows = @(
        @{ host = 'j'; file = '~/.fx/a.json'; format = 'json'; op = 'set'; key = @('apiKey'); value = '{ladder.default}' }
        @{ host = 'j'; file = '~/.fx/a.json'; format = 'json'; op = 'set'; key = @('model'); value = '{provider}/{ladder.default}' }
        @{ host = 'j'; file = '~/.fx/a.json'; format = 'json'; op = 'set'; key = @('small_model'); value = '{ladder.codingEconomy}' }
        @{ host = 'j'; file = '~/.fx/a.json'; format = 'json'; op = 'set'; key = @('deep', 'er', 'flag'); value = $true }
        @{ host = 'j'; file = '~/.fx/a.json'; format = 'json'; op = 'set'; key = @('env', 'REF'); value = '${AGENTHUB_FX_KEY}' }
        @{ host = 'j'; file = '~/.fx/a.json'; format = 'json'; op = 'set'; key = @('env', 'mixed'); value = 'x {"a":1} {other} {provider}' }
        @{ host = 'j'; file = '~/.fx/a.json'; format = 'json'; op = 'set'; key = @('legacy'); value = 'y'; onlyIfPresent = $true }
        @{ host = 'j'; file = '~/.fx/a.json'; format = 'json'; op = 'delete'; key = @('temp') }
        @{ host = 'j'; file = '~/.fx/a.json'; format = 'json'; op = 'prune'; key = @('provider'); by = 'key'; retired = 'providers' }
        @{ host = 'j'; file = '~/.fx/a.json'; format = 'json'; op = 'set'; key = @('provider', '*', 'enabled'); value = $true }
        @{ host = 'j'; file = '~/.fx/a.json'; format = 'json'; op = 'prune'; key = @('provider', '*', 'models'); by = 'key'; retired = 'models' }
        @{ host = 'j'; file = '~/.fx/a.json'; format = 'json'; op = 'prune'; key = @('list'); by = 'field'; field = 'id'; retired = 'models' }
        @{ host = 'j'; file = '~/.fx/a.json'; format = 'json'; op = 'prune'; key = @('factory'); by = 'field'; field = 'model'; stripPrefix = 'custom:'; retired = 'models' }
        @{ host = 'j'; file = '~/.fx/a.json'; format = 'json'; op = 'prune'; key = @('stuff'); matchPrefix = $true; retired = @('qwen4-max') }
        @{ host = 'j'; file = '~/.fx/a.json'; format = 'json'; op = 'upsert'; key = @('servers'); matchField = 'id'; value = @{ id = 's1'; url = '{provider}-new' } }
        @{ host = 'j'; file = '~/.fx/a.json'; format = 'json'; op = 'upsert'; key = @('servers'); matchField = 'id'; value = @{ id = 's3'; url = 'added' } }
        @{ host = 'j'; file = '~/.fx/a.json'; format = 'json'; op = 'upsert'; key = @('models'); entryKey = '{ladder.default}'; value = @{ name = 'n' } }
    )
    $jsonRegistry = Join-Path $root 'reg-json.json'
    New-RegistryFile $jsonRegistry $jsonRows
    $stdArgs = @('--home', $fx, '--registry', $jsonRegistry, '--overlay-file', $overlay)

    $shaBefore = Get-Sha $jsonFile
    $audit = Invoke-Std $stdArgs
    Assert-True ($audit.Exit -eq 0) "json audit should exit 0 even with drift: $($audit.Text)"
    Assert-True ((Get-Sha $jsonFile) -eq $shaBefore) 'audit changed a file'
    Assert-True ($audit.Text -match '\[j\] model: drift \(old-default -> fx-prov/fx-default\)') "audit should show the model drift: $($audit.Text)"
    Assert-True ($audit.Text -match '\[j\] small_model: key-missing \(absent -> fx-econ\)') 'audit should show a missing key'
    Assert-True ($audit.Text -match '\[j\] apiKey: drift \(set -> set\)') 'a secret-looking key must print "set" on both sides'
    Assert-True ($audit.Text -match '\[j\] prune provider: drift \(removed: dead-prov\)') 'audit should list the pruned provider'
    Assert-True ($audit.Text -match '\[j\] upsert servers: drift \(id=s1\)' -and $audit.Text -match '\[j\] upsert servers: added \(id=s3\)') 'audit should show list upsert replace and append'
    Assert-True ($audit.Text -match '\[j\] upsert models: added \(entry fx-default\)') 'audit should show the dict upsert'
    Assert-True ($audit.Text -match '\[j\] env\.REF: key-missing \(absent -> \$\{AGENTHUB_FX_KEY\}\)') 'a ${ENV} reference must stay literal'
    Assert-True ($audit.Text -match 'would change \.fx/a\.json sha256 [0-9a-f]{12} -> [0-9a-f]{12}') 'audit should say what it would change'
    $check = Invoke-Std ($stdArgs + '--check')
    Assert-True ($check.Exit -eq 1) '--check should exit 1 on drift'

    $apply = Invoke-Std ($stdArgs + '--apply')
    Assert-True ($apply.Exit -eq 0) "json apply failed: $($apply.Text)"
    $changed = @($apply.Lines | Where-Object { $_ -match '^changed [^ ]+ sha256 [0-9a-f]{12} -> [0-9a-f]{12}$' })
    Assert-True ($changed.Count -eq 1 -and $changed[0] -match '^changed \.fx/a\.json ') "apply should print one relative hash line: $($changed -join ' | ')"
    Assert-True ($apply.Text -match 'files written=1') 'apply should write exactly one file'
    $data = Read-Raw $jsonFile | ConvertFrom-Json
    Assert-True ($data.model -ceq 'fx-prov/fx-default' -and $data.small_model -ceq 'fx-econ') 'json templates not applied'
    Assert-True ($data.apiKey -ceq 'fx-default') 'json set over a secret-looking key not applied'
    Assert-True ($data.deep.er.flag -eq $true) 'json nested set did not create the tables'
    Assert-True ($data.env.REF -ceq '${AGENTHUB_FX_KEY}') 'the ${ENV} reference was altered'
    Assert-True ($data.env.mixed -ceq 'x {"a":1} {other} fx-prov') 'only provider and ladder tokens may be substituted'
    Assert-True ($data.legacy -ceq 'y') 'onlyIfPresent did not change an existing key'
    Assert-True ($null -eq $data.PSObject.Properties['temp']) 'json delete left the key'
    Assert-True ($null -eq $data.provider.PSObject.Properties['dead-prov']) 'json prune by key left the retired provider'
    Assert-True ($data.provider.live.enabled -eq $true -and $data.provider.live2.enabled -eq $true) "json '*' set did not reach every provider"
    Assert-True ($null -eq $data.provider.live.models.PSObject.Properties['old-model'] -and $null -ne $data.provider.live.models.PSObject.Properties['keep-model']) 'nested prune removed the wrong models'
    Assert-True (@($data.list).Count -eq 2 -and $data.list[0].id -ceq 'keep' -and $data.list[1] -ceq 'plain') 'list prune (dict by field and plain string) wrong'
    Assert-True (@($data.factory).Count -eq 1 -and $data.factory[0].model -ceq 'custom:keep') 'stripPrefix prune wrong'
    Assert-True (@($data.stuff).Count -eq 0) 'matchPrefix prune with a literal list wrong'
    Assert-True (@($data.servers).Count -eq 3 -and $data.servers[0].url -ceq 'fx-prov-new' -and $data.servers[1].url -ceq 'keep' -and $data.servers[2].id -ceq 's3') 'list upsert wrong'
    Assert-True ($data.models.'fx-default'.name -ceq 'n') 'dict upsert wrong'
    Assert-True ((Read-Raw $jsonFile).EndsWith("}`n") -and -not (Test-HasBom $jsonFile)) 'json must keep its trailing newline and stay BOM-free'
    Assert-True ((Read-Raw $jsonFile).StartsWith("{`n  `"apiKey`": `"fx-default`",`n  `"model`"")) 'json must be re-serialised with indent 2 and key order kept'
    Assert-True (@(Get-ChildItem -LiteralPath (Join-Path $fx '.fx') -Force | Where-Object { $_.Name -match '\.(tmp|bak)$|^\.agent-standard' }).Count -eq 0) 'apply must leave no temp or backup files'

    $again = Invoke-Std ($stdArgs + '--apply')
    Assert-True ($again.Exit -eq 0 -and $again.Text -match "agent-standard: \{'current': 17\} files written=0 deleted=0") "a second apply should report only current and write nothing: $($again.Text)"
    Assert-True (@($again.Lines | Where-Object { $_ -match '^changed ' }).Count -eq 0) 'a second apply must not write'
    $again = Invoke-Std ($stdArgs + '--check')
    Assert-True ($again.Exit -eq 0) '--check after apply should be clean'

    # --- json: bytes, BOM, CRLF, no-op, failure to place -----------------------------------------
    $bomFile = Join-Path $fx '.fx/bom.json'
    Write-Bytes $bomFile "{`r`n  `"model`": `"x`"`r`n}`r`n" $true
    $noNl = Join-Path $fx '.fx/nonl.json'
    Write-Bytes $noNl '{"model":"x","other":[1,2]}'
    $noop = Join-Path $fx '.fx/noop.json'
    Write-Bytes $noop '{"model":"fx-default","odd":   [1,2]}'
    $notTable = Join-Path $fx '.fx/nottable.json'
    Write-Bytes $notTable '{"model":"x"}'
    $badJson = Join-Path $fx '.fx/bad.json'
    Write-Bytes $badJson '{"model": '
    $rows = @(
        @{ host = 'b'; file = '~/.fx/bom.json'; format = 'json'; op = 'set'; key = @('model'); value = '{ladder.default}' }
        @{ host = 'n'; file = '~/.fx/nonl.json'; format = 'json'; op = 'set'; key = @('model'); value = '{ladder.default}' }
        @{ host = 'o'; file = '~/.fx/noop.json'; format = 'json'; op = 'set'; key = @('model'); value = '{ladder.default}' }
        @{ host = 't'; file = '~/.fx/nottable.json'; format = 'json'; op = 'set'; key = @('model', 'inner'); value = 1 }
        @{ host = 'x'; file = '~/.fx/bad.json'; format = 'json'; op = 'set'; key = @('model'); value = 'v' }
        @{ host = 'm'; file = '~/.fx/absent.json'; format = 'json'; op = 'set'; key = @('model'); value = 'v' }
    )
    $registry = Join-Path $root 'reg-bytes.json'
    New-RegistryFile $registry $rows
    $noopSha = Get-Sha $noop
    $notTableSha = Get-Sha $notTable
    $badSha = Get-Sha $badJson
    $run = Invoke-Std @('--home', $fx, '--registry', $registry, '--overlay-file', $overlay, '--apply')
    Assert-True ($run.Exit -eq 2) "error rows should make the run exit 2: $($run.Text)"
    Assert-Equal (Read-Raw $bomFile) "{`r`n  `"model`": `"fx-default`"`r`n}`r`n" 'CRLF and trailing newline must survive a json rewrite'
    Assert-True (Test-HasBom $bomFile) 'a UTF-8 BOM must survive a json rewrite'
    Assert-Equal (Read-Raw $noNl) "{`n  `"model`": `"fx-default`",`n  `"other`": [`n    1,`n    2`n  ]`n}" 'a file without a trailing newline must stay without one'
    Assert-True ((Get-Sha $noop) -eq $noopSha) 'a no-op row must leave the bytes identical, odd spacing included'
    Assert-True ($run.Text -match '\[o\] model: current') 'the no-op row should report current'
    Assert-True ($run.Text -match '\[t\] model\.inner: error \(.*not a table') "a non-table parent should be an error row: $($run.Text)"
    Assert-True ((Get-Sha $notTable) -eq $notTableSha) 'a failed row must not change the file'
    Assert-True ($run.Text -match '\[x\] model: error \(json parse error') 'an unparseable file should be an error row'
    Assert-True ((Get-Sha $badJson) -eq $badSha) 'an unparseable file must not be touched'
    Assert-True ($run.Text -match '\[m\] model: missing-file') 'a missing file should be reported'

    # --- toml ----------------------------------------------------------------------------------
    $tomlFile = Join-Path $fx '.fx/b.toml'
    Write-Bytes $tomlFile (LFN @'
# top comment
default_model = "old-default"   # inline comment
model_provider = "dead-prov"
approval = "never"

[model_providers.live]
name = "live"
# comment inside
base = "x"

[model_providers."dead.prov"]
name = "dead"

[model_providers."dead.prov".sub]
k = 1

[model.old-model]
x = 1

[model.old-model.nested]
y = 2

[model."qwen4-max"]
z = 1

# about keep
[model.keep]
# keep comment
w = 2   # trailing
list = [
  "a",
  "b",
]
'@)
    $tomlRows = @(
        @{ host = 't'; file = '~/.fx/b.toml'; format = 'toml'; op = 'set'; key = @('default_model'); value = '{ladder.default}' }
        @{ host = 't'; file = '~/.fx/b.toml'; format = 'toml'; op = 'set'; key = @('added_root'); value = 5 }
        @{ host = 't'; file = '~/.fx/b.toml'; format = 'toml'; op = 'set'; key = @('model_providers', 'live', 'name'); value = '{provider}' }
        @{ host = 't'; file = '~/.fx/b.toml'; format = 'toml'; op = 'set'; key = @('model_providers', 'live', 'extra'); value = $true }
        @{ host = 't'; file = '~/.fx/b.toml'; format = 'toml'; op = 'delete'; key = @('model_provider') }
        @{ host = 't'; file = '~/.fx/b.toml'; format = 'toml'; op = 'prune-tables'; key = @('model_providers'); retired = @('dead.prov') }
        @{ host = 't'; file = '~/.fx/b.toml'; format = 'toml'; op = 'prune-tables'; key = @('model'); retired = 'models' }
        @{ host = 't'; file = '~/.fx/b.toml'; format = 'toml'; op = 'set'; key = @('model', 'keep', 'w'); value = 3 }
        @{ host = 't'; file = '~/.fx/b.toml'; format = 'toml'; op = 'set'; key = @('model', 'keep', 'list'); value = @('x') }
        @{ host = 't'; file = '~/.fx/b.toml'; format = 'toml'; op = 'set'; key = @('model_providers', '*', 'wire'); value = 'chat' }
    )
    $tomlRegistry = Join-Path $root 'reg-toml.json'
    New-RegistryFile $tomlRegistry $tomlRows
    $tomlArgs = @('--home', $fx, '--registry', $tomlRegistry, '--overlay-file', $overlay)
    $audit = Invoke-Std $tomlArgs
    Assert-True ($audit.Exit -eq 0 -and $audit.Text -match '\[t\] default_model: drift \(old-default -> fx-default\)') "toml audit wrong: $($audit.Text)"
    Assert-True ($audit.Text -match '\[t\] prune-tables model: drift \(removed: old-model, qwen4-max\)') 'toml prune-tables audit should name the retired tables'
    $apply = Invoke-Std ($tomlArgs + '--apply')
    Assert-True ($apply.Exit -eq 0) "toml apply failed: $($apply.Text)"
    Assert-Equal (Read-Raw $tomlFile) (LFN @'
# top comment
default_model = "fx-default"   # inline comment
approval = "never"
added_root = 5

[model_providers.live]
name = "fx-prov"
# comment inside
base = "x"
extra = true
wire = "chat"

# about keep
[model.keep]
# keep comment
w = 3   # trailing
list = ["x"]
'@) 'toml edits must change only the named values and tables, keeping comments and order'
    $again = Invoke-Std ($tomlArgs + '--apply')
    Assert-True ($again.Exit -eq 0 -and $again.Text -match "\{'current': 10\} files written=0") "a second toml apply should change nothing: $($again.Text)"

    $tomlSpecial = Join-Path $fx '.fx/c.toml'
    $tomlSpecialIn = LF "[t]`nk = 1`n"
    Write-Bytes $tomlSpecial $tomlSpecialIn
    $tomlNoNl = Join-Path $fx '.fx/d.toml'
    Write-Bytes $tomlNoNl 'a = 1'
    $tomlCrlf = Join-Path $fx '.fx/e.toml'
    Write-Bytes $tomlCrlf "model = `"x`"`r`n`r`n[t]`r`nk = 1`r`n" $true
    $tomlInline = Join-Path $fx '.fx/f.toml'
    $tomlInlineIn = LF "inline = { a = 1 }`n"
    Write-Bytes $tomlInline $tomlInlineIn
    $rows = @(
        @{ host = 's'; file = '~/.fx/c.toml'; format = 'toml'; op = 'set'; key = @('r'); value = 1 }
        @{ host = 's'; file = '~/.fx/c.toml'; format = 'toml'; op = 'set'; key = @('missing', 'k'); value = 1 }
        @{ host = 's'; file = '~/.fx/c.toml'; format = 'toml'; op = 'set'; key = @('missing', 'k'); value = 1; onlyIfPresent = $true }
        @{ host = 's'; file = '~/.fx/c.toml'; format = 'toml'; op = 'set'; key = @('t', 'k'); value = 1 }
        @{ host = 's'; file = '~/.fx/c.toml'; format = 'toml'; op = 'set'; key = @('t', '*', 'z'); value = 1 }
        @{ host = 's'; file = '~/.fx/d.toml'; format = 'toml'; op = 'set'; key = @('b'); value = 2 }
        @{ host = 's'; file = '~/.fx/e.toml'; format = 'toml'; op = 'set'; key = @('model'); value = '{ladder.default}' }
        @{ host = 's'; file = '~/.fx/e.toml'; format = 'toml'; op = 'set'; key = @('newroot'); value = 1 }
        @{ host = 's'; file = '~/.fx/e.toml'; format = 'toml'; op = 'set'; key = @('t', 'k2'); value = 2 }
        @{ host = 's'; file = '~/.fx/f.toml'; format = 'toml'; op = 'set'; key = @('inline', 'a'); value = 2 }
    )
    $registry = Join-Path $root 'reg-toml-special.json'
    New-RegistryFile $registry $rows
    $inlineSha = Get-Sha $tomlInline
    $run = Invoke-Std @('--home', $fx, '--registry', $registry, '--overlay-file', $overlay, '--apply')
    Assert-True ($run.Text -match '\[s\] missing\.k: table-missing') "a missing toml table should be reported, not crash: $($run.Text)"
    Assert-True ($run.Text.Contains('[s] missing.k: key-missing (absent, onlyIfPresent skips it)')) "onlyIfPresent should say it skipped the key: $($run.Text)"
    Assert-True ($run.Text -match '\[s\] t\.\*\.z: no-match') 'a * over no child tables should report no-match'
    Assert-True ($run.Text -match '\[s\] inline\.a: error \(key sits inside an inline value') "an inline table must be refused, not edited: $($run.Text)"
    Assert-Equal (Read-Raw $tomlSpecial) (LF "r = 1`n`n[t]`nk = 1`n") 'a root key goes above the first table with a separating blank line'
    Assert-Equal (Read-Raw $tomlNoNl) "a = 1`nb = 2" 'a toml file without a trailing newline must stay without one'
    Assert-Equal (Read-Raw $tomlCrlf) "model = `"fx-default`"`r`nnewroot = 1`r`n`r`n[t]`r`nk = 1`r`nk2 = 2`r`n" 'toml must keep CRLF line endings for edits and inserts'
    Assert-True (Test-HasBom $tomlCrlf) 'a UTF-8 BOM must survive a toml edit'
    Assert-True ((Get-Sha $tomlInline) -eq $inlineSha) 'a refused toml edit must not change the file'

    # A dict whose parent has only [parent.child] headers is written as its own [parent.name] table.
    $tomlTables = Join-Path $fx '.fx/g.toml'
    Write-Bytes $tomlTables (LFN @'
[srv.a]
x = 1

[srv.c]
k = 1

[srv.c.sub]
y = 2

[other]
z = 1
'@)
    $tomlNested = Join-Path $fx '.fx/h.toml'
    Write-Bytes $tomlNested (LF "[srv.c]`nk = 1`n`n[srv.c.sub]`ny = 2`n")
    $rows = @(
        @{ host = 'g'; file = '~/.fx/g.toml'; format = 'toml'; op = 'set'; key = @('srv', 'b'); value = [ordered]@{ url = 'u'; on = $true } }
        @{ host = 'g'; file = '~/.fx/g.toml'; format = 'toml'; op = 'set'; key = @('srv', 'a'); value = [ordered]@{ x = 2; w = 'n' } }
        @{ host = 'h'; file = '~/.fx/h.toml'; format = 'toml'; op = 'set'; key = @('srv', 'c'); value = [ordered]@{ k = 3 } }
    )
    $registry = Join-Path $root 'reg-toml-tables.json'
    New-RegistryFile $registry $rows
    $nestedSha = Get-Sha $tomlNested
    $run = Invoke-Std @('--home', $fx, '--registry', $registry, '--overlay-file', $overlay, '--apply')
    Assert-True ($run.Text -match '\[h\] srv\.c: error \(target table has sub-tables') "a table with sub-tables must be refused, not replaced: $($run.Text)"
    Assert-True ((Get-Sha $tomlNested) -eq $nestedSha) 'a refused toml table write must not change the file'
    Assert-Equal (Read-Raw $tomlTables) (LFN @'
[srv.a]
x = 2
w = "n"

[srv.c]
k = 1

[srv.c.sub]
y = 2

[srv.b]
url = "u"
on = true

[other]
z = 1
'@) 'a dict goes in as its own table after its last sibling table, and an existing table is updated in place'
    $again = Invoke-Std @('--home', $fx, '--registry', $registry, '--overlay-file', $overlay, '--apply', '--only', 'g')
    Assert-True ($again.Text -match "\{'current': 2\} files written=0") "a second toml table write should change nothing: $($again.Text)"

    # With a [srv] header the dict stays an inline table; a dotted key that defines part of the target is refused.
    $tomlParent = Join-Path $fx '.fx/i.toml'
    Write-Bytes $tomlParent (LF "[srv]`nk = 1`n")
    $tomlDotted = Join-Path $fx '.fx/j.toml'
    Write-Bytes $tomlDotted (LF "srv.b.x = 1`n")
    $rows = @(
        @{ host = 'i'; file = '~/.fx/i.toml'; format = 'toml'; op = 'set'; key = @('srv', 'b'); value = [ordered]@{ url = 'u' } }
        @{ host = 'j'; file = '~/.fx/j.toml'; format = 'toml'; op = 'set'; key = @('srv', 'b'); value = [ordered]@{ url = 'u' } }
    )
    $registry = Join-Path $root 'reg-toml-parent.json'
    New-RegistryFile $registry $rows
    $dottedSha = Get-Sha $tomlDotted
    $run = Invoke-Std @('--home', $fx, '--registry', $registry, '--overlay-file', $overlay, '--apply', '--only', 'i', 'j')
    Assert-Equal (Read-Raw $tomlParent) (LF "[srv]`nk = 1`nb = { url = `"u`" }`n") 'under a [srv] header a dict must stay an inline table'
    Assert-True ($run.Text -match '\[j\] srv\.b: error \(target is partly defined elsewhere') "a dotted key under the target must be refused: $($run.Text)"
    Assert-True ((Get-Sha $tomlDotted) -eq $dottedSha) 'a refused dotted-key table write must not change the file'

    # --- jsonc ----------------------------------------------------------------------------------
    $jsoncPlain = Join-Path $fx '.fx/p.jsonc'
    Write-Bytes $jsoncPlain "{`n  `"chat.x`": false,`n  `"url`": `"http://example.invalid//path`",`n}`n"
    $jsoncComment = Join-Path $fx '.fx/q.jsonc'
    $jsoncCommentIn = "{`n  // keep me`n  `"chat.x`": false /* inline */`n}`n"
    Write-Bytes $jsoncComment $jsoncCommentIn
    $jsoncAllow = Join-Path $fx '.fx/r.jsonc'
    Write-Bytes $jsoncAllow "{`n  // lose me`n  `"chat.x`": false`n}`n"
    $jsoncCurrent = Join-Path $fx '.fx/s.jsonc'
    $jsoncCurrentIn = "{`n  // keep me`n  `"chat.x`": true`n}`n"
    Write-Bytes $jsoncCurrent $jsoncCurrentIn
    $rows = @(
        @{ host = 'p'; file = '~/.fx/p.jsonc'; format = 'jsonc'; op = 'set'; key = @('chat.x'); value = $true }
        @{ host = 'q'; file = '~/.fx/q.jsonc'; format = 'jsonc'; op = 'set'; key = @('chat.x'); value = $true }
        @{ host = 'r'; file = '~/.fx/r.jsonc'; format = 'jsonc'; op = 'set'; key = @('chat.x'); value = $true; allowCommentLoss = $true }
        @{ host = 'c'; file = '~/.fx/s.jsonc'; format = 'jsonc'; op = 'set'; key = @('chat.x'); value = $true }
    )
    $registry = Join-Path $root 'reg-jsonc.json'
    New-RegistryFile $registry $rows
    $run = Invoke-Std @('--home', $fx, '--registry', $registry, '--overlay-file', $overlay, '--apply')
    Assert-True ($run.Exit -eq 2) 'a refused jsonc row should make the run exit 2'
    $plainData = Read-Raw $jsoncPlain | ConvertFrom-Json
    Assert-True ($plainData.'chat.x' -eq $true -and $plainData.url -ceq 'http://example.invalid//path') 'jsonc without comments should be edited like json, keeping comment-like text inside strings'
    Assert-True ($run.Text -match '\[q\] chat\.x: refused \(the file has comments') "a jsonc file with comments must be refused: $($run.Text)"
    Assert-Equal (Read-Raw $jsoncComment) $jsoncCommentIn 'a refused jsonc file must stay byte-identical'
    $allowData = Read-Raw $jsoncAllow
    Assert-True ($allowData -notmatch '//' -and ($allowData | ConvertFrom-Json).'chat.x' -eq $true) 'allowCommentLoss should rewrite the file as plain JSON'
    Assert-Equal (Read-Raw $jsoncCurrent) $jsoncCurrentIn 'a jsonc row that is already current must not touch a file with comments'
    Assert-True ($run.Text -match '\[c\] chat\.x: current') 'a current jsonc row should report current'

    # --- yaml ----------------------------------------------------------------------------------
    $hasYaml = $false
    $savedPreference = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    & python -I -c 'import yaml' 2>$null | Out-Null
    $hasYaml = ($LASTEXITCODE -eq 0)
    $ErrorActionPreference = $savedPreference
    if (-not $hasYaml) { Write-Host 'SKIP: PyYAML is not importable here, so the yaml cases did not run (CI installs it)' }
    if ($hasYaml) {
    $yamlFile = Join-Path $fx '.fx/e.yaml'
    Write-Bytes $yamlFile (LFN @'
# hermes-like config
model:
  default: old-default   # trailing
  provider: dead-prov
providers:
  live:
    name: live
    enabled: false
  dead-prov:
    name: dead
    base_url: http://x:80/y
custom:
  - name: a
    k: 1
  - name: old-model
    k: 2
other: 1
'@)
    $yamlRows = @(
        @{ host = 'y'; file = '~/.fx/e.yaml'; format = 'yaml'; op = 'set'; key = @('model', 'default'); value = '{ladder.default}' }
        @{ host = 'y'; file = '~/.fx/e.yaml'; format = 'yaml'; op = 'set'; key = @('model', 'provider'); value = '{provider}' }
        @{ host = 'y'; file = '~/.fx/e.yaml'; format = 'yaml'; op = 'set'; key = @('model', 'fallback'); value = '{ladder.escalate}' }
        @{ host = 'y'; file = '~/.fx/e.yaml'; format = 'yaml'; op = 'prune'; key = @('providers'); by = 'key'; retired = 'providers' }
        @{ host = 'y'; file = '~/.fx/e.yaml'; format = 'yaml'; op = 'set'; key = @('providers', '*', 'enabled'); value = $true }
        @{ host = 'y'; file = '~/.fx/e.yaml'; format = 'yaml'; op = 'prune'; key = @('custom'); by = 'field'; field = 'name'; retired = 'models' }
        @{ host = 'y'; file = '~/.fx/e.yaml'; format = 'yaml'; op = 'delete'; key = @('other') }
        @{ host = 'y'; file = '~/.fx/e.yaml'; format = 'yaml'; op = 'set'; key = @('agent', 'mode'); value = $true }
        @{ host = 'y'; file = '~/.fx/e.yaml'; format = 'yaml'; op = 'upsert'; key = @('providers'); entryKey = '{provider}'; value = [ordered]@{ name = 'fx-name'; enabled = $true; base_url = 'https://x.example/v1'; models = @('{ladder.default}', '{ladder.codingEconomy}') } }
    )
    $yamlRegistry = Join-Path $root 'reg-yaml.json'
    New-RegistryFile $yamlRegistry $yamlRows
    $yamlArgs = @('--home', $fx, '--registry', $yamlRegistry, '--overlay-file', $overlay)
    $audit = Invoke-Std $yamlArgs
    Assert-True ($audit.Exit -eq 0 -and $audit.Text -match '\[y\] model\.default: drift \(old-default -> fx-default\)') "yaml audit wrong: $($audit.Text)"
    $apply = Invoke-Std ($yamlArgs + '--apply')
    Assert-True ($apply.Exit -eq 0) "yaml apply failed: $($apply.Text)"
    Assert-Equal (Read-Raw $yamlFile) (LFN @'
# hermes-like config
model:
  default: fx-default   # trailing
  provider: fx-prov
  fallback: fx-big
providers:
  live:
    name: live
    enabled: true
  fx-prov:
    name: fx-name
    enabled: true
    base_url: https://x.example/v1
    models: ["fx-default", "fx-econ"]
custom:
  - name: a
    k: 1
agent:
  mode: true
'@) 'yaml edits must change only what the rows name, keeping comments'
    $again = Invoke-Std ($yamlArgs + '--apply')
    Assert-True ($again.Exit -eq 0 -and $again.Text -match "\{'current': 9\} files written=0") "a second yaml apply should change nothing: $($again.Text)"

    $yamlCrlf = Join-Path $fx '.fx/f.yaml'
    Write-Bytes $yamlCrlf "a:`r`n  b: 1`r`n"
    $yamlTab = Join-Path $fx '.fx/g.yaml'
    $yamlTabIn = "a:`n`tb: 1`n"
    Write-Bytes $yamlTab $yamlTabIn
    $yamlDocs = Join-Path $fx '.fx/h.yaml'
    $yamlDocsIn = "a: 1`n---`nb: 2`n"
    Write-Bytes $yamlDocs $yamlDocsIn
    $yamlScalar = Join-Path $fx '.fx/i.yaml'
    $yamlScalarIn = "a: plain`nlist:`n  - x`n"
    Write-Bytes $yamlScalar $yamlScalarIn
    $rows = @(
        @{ host = 'y'; file = '~/.fx/f.yaml'; format = 'yaml'; op = 'set'; key = @('a', 'b'); value = 2 }
        @{ host = 'y'; file = '~/.fx/f.yaml'; format = 'yaml'; op = 'set'; key = @('a', 'c'); value = 'a: b' }
        @{ host = 'z'; file = '~/.fx/g.yaml'; format = 'yaml'; op = 'set'; key = @('a', 'b'); value = 2 }
        @{ host = 'd'; file = '~/.fx/h.yaml'; format = 'yaml'; op = 'set'; key = @('a'); value = 2 }
        @{ host = 'v'; file = '~/.fx/i.yaml'; format = 'yaml'; op = 'set'; key = @('a', 'deeper'); value = 2 }
        @{ host = 'v'; file = '~/.fx/i.yaml'; format = 'yaml'; op = 'set'; key = @('list'); value = 'oops' }
        @{ host = 'v'; file = '~/.fx/i.yaml'; format = 'yaml'; op = 'upsert'; key = @('list'); matchField = 'id'; value = @{ id = 'q' } }
    )
    $registry = Join-Path $root 'reg-yaml-special.json'
    New-RegistryFile $registry $rows
    $run = Invoke-Std @('--home', $fx, '--registry', $registry, '--overlay-file', $overlay, '--apply')
    Assert-True ($run.Exit -eq 2) 'yaml refusals should make the run exit 2'
    Assert-Equal (Read-Raw $yamlCrlf) "a:`r`n  b: 2`r`n  c: `"a: b`"`r`n" 'yaml must keep CRLF and quote a value that needs it'
    Assert-Equal (Read-Raw $yamlTab) $yamlTabIn 'a tab-indented yaml file must be left alone'
    Assert-True ($run.Text -match '\[z\] a\.b: error \(yaml parse error') "a yaml file that does not parse should be an error row: $($run.Text)"
    Assert-Equal (Read-Raw $yamlDocs) $yamlDocsIn 'a multi-document yaml file must be left alone'
    Assert-True ($run.Text -match '\[d\] a: error') 'a multi-document yaml file should be an error row'
    Assert-Equal (Read-Raw $yamlScalar) $yamlScalarIn 'refused yaml edits must leave the file byte-identical'
    Assert-True ($run.Text -match '\[v\] a\.deeper: error' -and $run.Text -match '\[v\] list: error' -and $run.Text -match '\[v\] upsert list: error \(yaml upsert supports dict entries only') "yaml must refuse a scalar parent, a collection overwrite and a list upsert: $($run.Text)"

    # A mapping value goes in as a block mapping, new or replacing a one-line flow mapping: hosts that
    # round-trip their config (Hermes) re-wrap a long flow mapping across lines, which the scanner cannot read.
    $yamlMap = Join-Path $fx '.fx/j.yaml'
    Write-Bytes $yamlMap (LFN @'
servers:
  old: {url: x}
  keep:
    url: k
tail: 1
'@)
    $rows = @(
        @{ host = 'm'; file = '~/.fx/j.yaml'; format = 'yaml'; op = 'set'; key = @('servers', 'new'); value = [ordered]@{ url = 'u'; enabled = $false; headers = [ordered]@{ 'x-api-key' = 'v' } } }
        @{ host = 'm'; file = '~/.fx/j.yaml'; format = 'yaml'; op = 'set'; key = @('servers', 'old'); value = [ordered]@{ url = 'y' } }
    )
    $registry = Join-Path $root 'reg-yaml-map.json'
    New-RegistryFile $registry $rows
    $run = Invoke-Std @('--home', $fx, '--registry', $registry, '--overlay-file', $overlay, '--apply', '--only', 'm')
    Assert-True ($run.Exit -eq 0) "yaml mapping writes failed: $($run.Text)"
    Assert-Equal (Read-Raw $yamlMap) (LFN @'
servers:
  old:
    url: y
  keep:
    url: k
  new:
    url: u
    enabled: false
    headers:
      x-api-key: v
tail: 1
'@) 'a mapping value must be written as a block mapping, new or replacing a flow mapping'
    $again = Invoke-Std @('--home', $fx, '--registry', $registry, '--overlay-file', $overlay, '--apply', '--only', 'm')
    Assert-True ($again.Text -match "\{'current': 2\} files written=0") "a second yaml mapping write should change nothing: $($again.Text)"

    }

    # --- templates, validation and overlay checks ------------------------------------------------
    $probeFile = Join-Path $fx '.fx/probe.json'
    $probeIn = '{"a":1}'
    Write-Bytes $probeFile $probeIn
    $probeSha = Get-Sha $probeFile
    function New-ProbeRows($Row) {
        $path = Join-Path $root "reg-$([guid]::NewGuid().ToString('N')).json"
        New-RegistryFile $path @($Row)
        return $path
    }
    function With([hashtable]$Base, [hashtable]$Override) {
        $copy = $Base.Clone()
        foreach ($name in $Override.Keys) { $copy[$name] = $Override[$name] }
        return $copy
    }
    $baseRow = @{ host = 'v'; file = '~/.fx/probe.json'; format = 'json'; op = 'set'; key = @('a'); value = 2 }
    $unknown = Invoke-Std @('--home', $fx, '--registry', (New-ProbeRows (With $baseRow @{ value = '{ladder.nope}' })), '--overlay-file', $overlay, '--apply')
    Assert-True ($unknown.Exit -eq 2 -and $unknown.Text -match "unknown ladder role 'nope'") "an unknown ladder role must be a hard error naming it: $($unknown.Text)"
    Assert-True ((Get-Sha $probeFile) -eq $probeSha) 'a validation error must change nothing'
    $keyToken = Invoke-Std @('--home', $fx, '--registry', (New-ProbeRows (With $baseRow @{ key = @('{provider}', 'a') })), '--overlay-file', $overlay)
    Assert-True ($keyToken.Exit -eq 2 -and $keyToken.Text -match 'key parts') 'tokens in key parts must be refused'
    $badOp = Invoke-Std @('--home', $fx, '--registry', (New-ProbeRows (With $baseRow @{ op = 'frobnicate' })), '--overlay-file', $overlay)
    Assert-True ($badOp.Exit -eq 2 -and $badOp.Text -match 'op must be one of') 'an unknown op must be refused'
    $tomlUpsert = Invoke-Std @('--home', $fx, '--registry', (New-ProbeRows @{ host = 'v'; file = '~/x.toml'; format = 'toml'; op = 'upsert'; key = @('a'); matchField = 'id'; value = @{ id = 'q' } }), '--overlay-file', $overlay)
    Assert-True ($tomlUpsert.Exit -eq 2 -and $tomlUpsert.Text -match 'upsert is not supported for toml') 'upsert on toml must be refused up front'
    $jsonTables = Invoke-Std @('--home', $fx, '--registry', (New-ProbeRows @{ host = 'v'; file = '~/x.json'; format = 'json'; op = 'prune-tables'; key = @('a'); retired = 'models' }), '--overlay-file', $overlay)
    Assert-True ($jsonTables.Exit -eq 2 -and $jsonTables.Text -match 'prune-tables is toml only') 'prune-tables on json must be refused'
    $badRetired = Invoke-Std @('--home', $fx, '--registry', (New-ProbeRows @{ host = 'v'; file = '~/x.json'; format = 'json'; op = 'prune'; key = @('a'); retired = 'everything' }), '--overlay-file', $overlay)
    Assert-True ($badRetired.Exit -eq 2 -and $badRetired.Text -match 'retired must be') 'an unknown retired source must be refused'

    $malformed = [ordered]@{
        'schema version 2' = { param($p) Write-Bytes $p '{"schemaVersion":2,"provider":"p","ladder":{"default":"m"}}' }
        'empty ladder' = { param($p) Write-Bytes $p '{"schemaVersion":1,"provider":"p","ladder":{}}' }
        'non-string ladder value' = { param($p) Write-Bytes $p '{"schemaVersion":1,"provider":"p","ladder":{"default":3}}' }
        'empty ladder value' = { param($p) Write-Bytes $p '{"schemaVersion":1,"provider":"p","ladder":{"default":""}}' }
        'invalid json' = { param($p) Write-Bytes $p '{"schemaVersion":1,' }
        'retired is not a list' = { param($p) Write-Bytes $p '{"schemaVersion":1,"provider":"p","ladder":{"default":"m"},"retiredModels":"x"}' }
        'bad overlay row' = { param($p) Write-Bytes $p '{"schemaVersion":1,"provider":"p","ladder":{"default":"m"},"settings":[{"host":"h"}]}' }
    }
    foreach ($name in $malformed.Keys) {
        $path = Join-Path $root "malformed/$([guid]::NewGuid().ToString('N')).json"
        New-Item -ItemType Directory -Path (Split-Path -Parent $path) -Force | Out-Null
        & $malformed[$name] $path
        $result = Invoke-Std @('--home', $fx, '--overlay-file', $path, '--apply')
        Assert-True ($result.Exit -eq 2 -and $result.Text -match 'overlay error') "a malformed overlay ($name) must be a hard error: exit $($result.Exit) $($result.Text)"
    }

    # --- the ladder must exist in a sibling inference-providers.json -----------------------------
    function New-SiblingCase([string]$Name, [hashtable]$Overlay, [string]$Catalog) {
        $dir = Join-Path $root "sibling-$Name"
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
        New-OverlayFile (Join-Path $dir 'agent-standard.json') $Overlay
        if ($Catalog) { Write-Bytes (Join-Path $dir 'inference-providers.json') $Catalog }
        return (Join-Path $dir 'agent-standard.json')
    }
    $catalog = '{"provider":{"id":"fx-prov"},"models":[{"id":"fx-default"},{"id":"fx-econ"},{"id":"fx-big"}]}'
    $okSibling = New-SiblingCase 'ok' @{} $catalog
    $result = Invoke-Std @('--home', $fx, '--overlay-file', $okSibling)
    Assert-True ($result.Exit -eq 0) "a ladder whose values are all catalog ids should pass: $($result.Text)"
    $badModel = New-SiblingCase 'badmodel' @{ ladder = [ordered]@{ default = 'fx-default'; escalate = 'not-in-catalog' } } $catalog
    $result = Invoke-Std @('--home', $fx, '--overlay-file', $badModel)
    Assert-True ($result.Exit -eq 2 -and $result.Text -match "role 'escalate'" -and $result.Text -match "'not-in-catalog'") "a ladder value missing from the catalog must name the role and value: $($result.Text)"
    $badProvider = New-SiblingCase 'badprov' @{ provider = 'other-prov' } $catalog
    $result = Invoke-Std @('--home', $fx, '--overlay-file', $badProvider)
    Assert-True ($result.Exit -eq 2 -and $result.Text -match "provider 'other-prov'") "a provider that is not the catalog's provider.id must be refused: $($result.Text)"
    $noSibling = New-SiblingCase 'none' @{ ladder = [ordered]@{ default = 'anything-goes' } } ''
    $result = Invoke-Std @('--home', $fx, '--overlay-file', $noSibling)
    Assert-True ($result.Exit -eq 0) 'with no sibling catalog the ladder check is skipped'
    $noModels = New-SiblingCase 'nomodels' @{ ladder = [ordered]@{ default = 'anything-goes' } } '{"provider":{"id":"fx-prov"}}'
    $result = Invoke-Std @('--home', $fx, '--overlay-file', $noModels)
    Assert-True ($result.Exit -eq 0) 'a sibling catalog without a models array skips the ladder check'

    # --- rows supplied by the overlay, appended after the registry's ------------------------------
    $ovFile = Join-Path $fx '.fx/ov.json'
    Write-Bytes $ovFile '{"x":0,"keep":true}'
    $ovStale = Join-Path $fx '.fx/ovstale/old.cache'
    Write-Bytes $ovStale 'stale'
    $ovKeep = Join-Path $fx '.fx/ovstale/keep.txt'
    Write-Bytes $ovKeep 'keep'
    $ovRows = @(
        @{ host = 'o'; file = '~/.fx/ov.json'; format = 'json'; op = 'set'; key = @('y'); value = '{provider}' }
        @{ host = 'o'; file = '~/.fx/ov.json'; format = 'json'; op = 'set'; key = @('dead-literal-key', 'model'); value = '{ladder.default}' }
        @{ host = 'ord'; file = '~/.fx/ov.json'; format = 'json'; op = 'set'; key = @('order'); value = '{ladder.default}' }
    )
    $ovDelete = @(@{ host = 'o'; glob = '~/.fx/ovstale/*.cache'; why = 'synthetic stale cache' })
    $ovOverlay = Join-Path $root 'ov-overlay/agent-standard.json'
    New-OverlayFile $ovOverlay @{ settings = $ovRows; deleteFiles = $ovDelete }
    $ovPublic = Join-Path $root 'reg-ov-public.json'
    New-RegistryFile $ovPublic @(
        @{ host = 'o'; file = '~/.fx/ov.json'; format = 'json'; op = 'set'; key = @('x'); value = 1 }
        @{ host = 'ord'; file = '~/.fx/ov.json'; format = 'json'; op = 'set'; key = @('order'); value = 'public' }
    )
    $ovArgs = @('--home', $fx, '--registry', $ovPublic, '--overlay-file', $ovOverlay)
    $audit = Invoke-Std $ovArgs
    $publicAt = $audit.Lines.IndexOf(($audit.Lines | Where-Object { $_ -like '`[ord`] order: key-missing (absent -> public)' } | Select-Object -First 1))
    $overlayAt = $audit.Lines.IndexOf(($audit.Lines | Where-Object { $_ -like '`[o`] y: *' } | Select-Object -First 1))
    Assert-True ($publicAt -ge 0 -and $overlayAt -gt $publicAt) "registry rows must be listed before overlay rows: $($audit.Text)"
    Assert-True ($audit.Exit -eq 0 -and $audit.Text -match [regex]::Escape("stale file: $ovStale (5 bytes)")) "audit should list the overlay's stale file: $($audit.Text)"
    Assert-True ((Test-Path -LiteralPath $ovStale) -and (Test-Path -LiteralPath $ovKeep)) 'audit must not delete anything'
    Assert-True ((Invoke-Std ($ovArgs + '--check')).Exit -eq 1) '--check should see a stale file as drift'
    $apply = Invoke-Std ($ovArgs + '--apply')
    Assert-True ($apply.Exit -eq 0) "overlay rows apply failed: $($apply.Text)"
    $ovData = Read-Raw $ovFile | ConvertFrom-Json
    Assert-True ($ovData.x -eq 1 -and $ovData.y -ceq 'fx-prov' -and $ovData.keep -eq $true) 'registry and overlay rows should both apply'
    Assert-True ($ovData.order -ceq 'fx-default') 'overlay rows must run after the registry rows, so the overlay wins a shared key'
    Assert-True ($ovData.'dead-literal-key'.model -ceq 'fx-default') 'an overlay row with a literal key part should apply'
    Assert-True ((-not (Test-Path -LiteralPath $ovStale)) -and (Test-Path -LiteralPath $ovKeep)) 'an overlay deleteFiles entry should remove only its matches'
    Assert-True ($apply.Text -match 'deleted=1') 'apply should count the deleted file'
    # 'ord' sets one key from both sources on purpose, so it can never settle; the other host must.
    $again = Invoke-Std ($ovArgs + @('--apply', '--only', 'o'))
    Assert-True ($again.Exit -eq 0 -and $again.Text -match "\{'current': 3\} files written=0 deleted=0" -and $again.Text -notmatch 'stale file') "a second apply of overlay rows should change nothing: $($again.Text)"

    # --- --only ------------------------------------------------------------------------------
    $onlyA = Join-Path $fx '.fx/only-a.json'
    $onlyB = Join-Path $fx '.fx/only-b.json'
    Write-Bytes $onlyA '{"v":0}'
    Write-Bytes $onlyB '{"v":0}'
    $onlyStale = Join-Path $fx '.fx/onlystale'
    Write-Bytes (Join-Path $onlyStale 'a.old') 'a'
    Write-Bytes (Join-Path $onlyStale 'b.old') 'b'
    $rows = @(
        @{ host = 'Alpha'; file = '~/.fx/only-a.json'; format = 'json'; op = 'set'; key = @('v'); value = 1 }
        @{ host = 'beta'; file = '~/.fx/only-b.json'; format = 'json'; op = 'set'; key = @('v'); value = 1 }
    )
    $deletes = @(
        @{ host = 'alpha'; glob = '~/.fx/onlystale/a.old'; why = 'synthetic' }
        @{ host = 'beta'; glob = '~/.fx/onlystale/b.old'; why = 'synthetic' }
    )
    $registry = Join-Path $root 'reg-only.json'
    New-RegistryFile $registry $rows $deletes
    $run = Invoke-Std @('--home', $fx, '--registry', $registry, '--overlay-file', $overlay, '--only', 'alpha', '--apply')
    Assert-True ($run.Exit -eq 0 -and $run.Text -match '\[Alpha\]' -and $run.Text -notmatch '\[beta\]') "--only should list only the named host: $($run.Text)"
    Assert-True ((Read-Raw $onlyA) -match '"v": 1' -and (Read-Raw $onlyB) -match '"v":0') '--only must edit only the named host'
    Assert-True ((-not (Test-Path -LiteralPath (Join-Path $onlyStale 'a.old'))) -and (Test-Path -LiteralPath (Join-Path $onlyStale 'b.old'))) '--only must filter deleteFiles too'

    # --- APPDATA and LOCALAPPDATA tokens, and the boundary around the home ----------------------
    $roaming = Join-Path $fx 'AppData/Roaming/fx/r.json'
    $local = Join-Path $fx 'AppData/Local/fx/l.json'
    $outsideFile = Join-Path $outside 'x.json'
    Write-Bytes $roaming '{"v":0}'
    Write-Bytes $local '{"v":0}'
    Write-Bytes $outsideFile '{"v":0}'
    $outsideSha = Get-Sha $outsideFile
    $rows = @(
        @{ host = 'app'; file = '%APPDATA%/fx/r.json'; format = 'json'; op = 'set'; key = @('v'); value = 1 }
        @{ host = 'app'; file = '%LOCALAPPDATA%/fx/l.json'; format = 'json'; op = 'set'; key = @('v'); value = 1 }
        @{ host = 'out'; file = $outsideFile.Replace('\', '/'); format = 'json'; op = 'set'; key = @('v'); value = 1 }
    )
    $registry = Join-Path $root 'reg-tokens.json'
    New-RegistryFile $registry $rows
    $run = Invoke-Std @('--home', $fx, '--registry', $registry, '--overlay-file', $overlay, '--apply')
    Assert-True ((Read-Raw $roaming) -match '"v": 1' -and (Read-Raw $local) -match '"v": 1') '%APPDATA% and %LOCALAPPDATA% should resolve under --home'
    Assert-True ($run.Exit -eq 2 -and $run.Text -match '\[out\] v: refused \(file is outside') "a row naming a file outside the home must be refused: $($run.Text)"
    Assert-True ((Get-Sha $outsideFile) -eq $outsideSha) 'a refused outside file must not change'

    # a URL carrying user info prints as "set" even under a key that does not look secret
    $urlFile = Join-Path $fx '.fx/url.json'
    Write-Bytes $urlFile '{"baseURL":"https://fxuser:FAKE-URLPASS@example.com/v1","cache":"fxuser:FAKE-CACHEPASS@example.com:6379"}'
    $registry = Join-Path $root 'reg-url.json'
    New-RegistryFile $registry @(
        @{ host = 'url'; file = '~/.fx/url.json'; format = 'json'; op = 'set'; key = @('baseURL'); value = 'https://example.com/v1' }
        @{ host = 'url'; file = '~/.fx/url.json'; format = 'json'; op = 'set'; key = @('cache'); value = 'example.com:6379' }
    )
    $run = Invoke-Std @('--home', $fx, '--registry', $registry, '--overlay-file', $overlay)
    Assert-True ($run.Text -match 'baseURL: drift \(set -> https://example.com/v1\)' -and -not $run.Text.Contains('FAKE-URLPASS')) "a URL with user info must print as set: $($run.Text)"
    Assert-True ($run.Text -match 'cache: drift \(set -> example.com:6379\)' -and -not $run.Text.Contains('FAKE-CACHEPASS')) "user:password@host without a scheme must print as set: $($run.Text)"

    # --- deleteFiles --------------------------------------------------------------------------
    $stale = Join-Path $fx '.fx/stale'
    Write-Bytes (Join-Path $stale 'a.bak') 'aaaa'
    Write-Bytes (Join-Path $stale 'b.bak') 'bb'
    Write-Bytes (Join-Path $stale 'keep.txt') 'k'
    New-Item -ItemType Directory -Path (Join-Path $stale 'sub.bak') | Out-Null
    Write-Bytes (Join-Path $stale 'sub.bak/inner.txt') 'i'
    $outsideBak = Join-Path $outside 'victim.bak'
    Write-Bytes $outsideBak 'victim'
    $outsideName = Split-Path -Leaf $outside
    $deletes = @(
        @{ host = 'd'; glob = '~/.fx/stale/*.bak'; why = 'synthetic stale backups' }
        @{ host = 'd'; glob = "$($outside.Replace('\', '/'))/*.bak"; why = 'synthetic outside path' }
        @{ host = 'd'; glob = "~/../$outsideName/*.bak"; why = 'synthetic dot-dot escape' }
    )
    $registry = Join-Path $root 'reg-delete.json'
    New-RegistryFile $registry @() $deletes
    $delArgs = @('--home', $fx, '--registry', $registry, '--overlay-file', $overlay)
    $audit = Invoke-Std $delArgs
    Assert-True ($audit.Text -match [regex]::Escape("stale file: $(Join-Path $stale 'a.bak') (4 bytes)") -and $audit.Text -match [regex]::Escape("stale file: $(Join-Path $stale 'b.bak') (2 bytes)")) "audit should list each stale file with its size: $($audit.Text)"
    Assert-True ($audit.Text -match 'skipped: .*sub\.bak is a directory') 'a directory match must be skipped, not deleted'
    Assert-True ((Test-Path -LiteralPath (Join-Path $stale 'a.bak')) -and (Test-Path -LiteralPath (Join-Path $stale 'b.bak'))) 'audit must not delete'
    Assert-True ($audit.Text -match 'refused \(outside home' -and $audit.Exit -eq 2) 'a glob that reaches outside the home must be refused'
    $apply = Invoke-Std ($delArgs + '--apply')
    Assert-True ((-not (Test-Path -LiteralPath (Join-Path $stale 'a.bak'))) -and (-not (Test-Path -LiteralPath (Join-Path $stale 'b.bak')))) 'apply should delete the matched files'
    Assert-True ((Test-Path -LiteralPath (Join-Path $stale 'keep.txt')) -and (Test-Path -LiteralPath (Join-Path $stale 'sub.bak/inner.txt'))) 'apply must keep unmatched files and never delete directories'
    Assert-True (Test-Path -LiteralPath $outsideBak) 'a file outside the home must never be deleted'
    Assert-True ($apply.Text -match 'deleted=2') 'apply should count two deletions'

    # a directory link inside the home that points outside it: a junction on Windows, a symlink
    # elsewhere (pwsh on Linux and macOS accepts -ItemType Junction but creates nothing)
    $dirLinkType = if ($PSVersionTable.PSVersion.Major -lt 6 -or $IsWindows) { 'Junction' } else { 'SymbolicLink' }
    function New-DirLink([string]$Path, [string]$Target) {
        New-Item -ItemType $dirLinkType -Path $Path -Target $Target -ErrorAction Stop | Out-Null
        $made = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
        if (-not $made -or -not $made.LinkType) { throw "New-Item -ItemType $dirLinkType created no link at $Path" }
    }
    $target = Join-Path $outside 'target'
    Write-Bytes (Join-Path $target 'through.bak') 'through'
    Write-Bytes (Join-Path $target 'nested/deep.txt') 'deep'
    $junction = Join-Path $fx '.fx/jx'
    $junctionMade = $false
    try {
        New-DirLink $junction $target
        $links.Add($junction)
        $junctionMade = $true
    } catch {
        Write-Host "NOTE: directory link creation not permitted ($($_.Exception.Message)); directory-link cases skipped"
    }
    if ($junctionMade) {
        $withLink = Join-Path $fx '.fx/withlink'
        New-Item -ItemType Directory -Path $withLink | Out-Null
        Write-Bytes (Join-Path $withLink 'plain.txt') 'plain'
        $inner = Join-Path $withLink 'inner'
        New-DirLink $inner $target
        $links.Add($inner)
        $deletes = @(
            @{ host = 'j'; glob = '~/.fx/jx/*.bak'; why = 'a file reached through a junction' }
            @{ host = 'j'; glob = '~/.fx/jx'; why = 'the junction itself'; dirs = $true; recursive = $true }
            @{ host = 'j'; glob = '~/.fx/withlink'; why = 'a directory holding a junction'; dirs = $true; recursive = $true }
        )
        $registry = Join-Path $root 'reg-junction.json'
        New-RegistryFile $registry @() $deletes
        $run = Invoke-Std @('--home', $fx, '--registry', $registry, '--overlay-file', $overlay, '--apply')
        Assert-True ((Test-Path -LiteralPath (Join-Path $target 'through.bak')) -and (Test-Path -LiteralPath (Join-Path $target 'nested/deep.txt'))) "a junction must never be followed into its target: $($run.Text)"
        Assert-True ($run.Text -match 'refused \(outside home') "a file reached through a directory link to outside must be refused: $($run.Text)"
        Assert-True ($run.Text -match 'skipped: .*jx is a link') 'a directory link matched by a dirs row must be skipped'
        Assert-True ($run.Text -match 'withlink: refused \(the directory contains a link') 'a directory holding a directory link must be refused whole'
        Assert-True (Test-Path -LiteralPath (Join-Path $withLink 'plain.txt')) 'a refused directory must keep its other files'

        # a settings row whose file sits behind a directory link to outside the home is refused,
        # unless the overlay names the link's real location in linkedRoots
        $linkedFile = Join-Path $target 'cfg.json'
        Write-Bytes $linkedFile '{"v":0}'
        $linkedSha = Get-Sha $linkedFile
        $registry = Join-Path $root 'reg-linked-settings.json'
        New-RegistryFile $registry @(@{ host = 'lnk'; file = '~/.fx/jx/cfg.json'; format = 'json'; op = 'set'; key = @('v'); value = 1 })
        $run = Invoke-Std @('--home', $fx, '--registry', $registry, '--overlay-file', $overlay, '--apply')
        Assert-True ($run.Exit -eq 2 -and $run.Text -match '\[lnk\] v: refused \(file is reached through a link') "a settings file behind a directory link to outside must be refused: $($run.Text)"
        Assert-True ((Get-Sha $linkedFile) -eq $linkedSha) 'a refused linked settings file must not change'
        $linkedOverlay = Join-Path $root 'overlay-linked/agent-standard.json'
        New-OverlayFile $linkedOverlay @{ linkedRoots = @($target) }
        $run = Invoke-Std @('--home', $fx, '--registry', $registry, '--overlay-file', $linkedOverlay, '--apply')
        Assert-True ($run.Exit -eq 0 -and (Read-Raw $linkedFile) -match '"v": 1') "linkedRoots must allow the named real location: $($run.Text)"
        $foreignRoot = if ($PSVersionTable.PSVersion.Major -lt 6 -or $IsWindows) { '/opt/fx-linked' } else { 'Z:\fx-linked' }
        $foreignOverlay = Join-Path $root 'overlay-linked-foreign/agent-standard.json'
        New-OverlayFile $foreignOverlay @{ linkedRoots = @($foreignRoot) }
        $run = Invoke-Std @('--home', $fx, '--registry', $registry, '--overlay-file', $foreignOverlay)
        Assert-True ($run.Exit -eq 2 -and $run.Text -match '\[lnk\] v: refused \(file is reached through a link') "a linkedRoots entry for another OS must load and allow nothing here: $($run.Text)"
        $badOverlay = Join-Path $root 'overlay-linked-bad/agent-standard.json'
        New-OverlayFile $badOverlay @{ linkedRoots = @('relative/dir') }
        $run = Invoke-Std @('--home', $fx, '--registry', $registry, '--overlay-file', $badOverlay)
        Assert-True ($run.Exit -eq 2 -and $run.Text -match 'linkedRoots must be a list of absolute directory paths') "a relative linkedRoots entry must be rejected: $($run.Text)"
    }

    # a symlink to a file outside the home, if the runner may create one
    $symlinkMade = $false
    $linkPath = Join-Path $stale 'link.bak'
    try {
        New-Item -ItemType SymbolicLink -Path $linkPath -Target $outsideBak -ErrorAction Stop | Out-Null
        $links.Add($linkPath)
        $symlinkMade = $true
    } catch {
        Write-Host "NOTE: symlink creation not permitted ($($_.Exception.Message)); symlink case skipped"
    }
    if ($symlinkMade) {
        $registry = Join-Path $root 'reg-symlink.json'
        New-RegistryFile $registry @() @(@{ host = 'd'; glob = '~/.fx/stale/*.bak'; why = 'a symlink match' })
        $run = Invoke-Std @('--home', $fx, '--registry', $registry, '--overlay-file', $overlay, '--apply')
        Assert-True ((Test-Path -LiteralPath $outsideBak) -and (Test-Path -LiteralPath $linkPath)) "a symlink and its target must both survive: $($run.Text)"
        Assert-True ($run.Text -match 'skipped: .*link\.bak is a link') 'a symlink match must be skipped'
    }

    # directory rows: empty directory goes, non-empty needs recursive
    $emptyDir = Join-Path $fx '.fx/emptydir'
    New-Item -ItemType Directory -Path $emptyDir | Out-Null
    $fullDir = Join-Path $fx '.fx/fulldir'
    Write-Bytes (Join-Path $fullDir 'sub/x.txt') 'x'
    $recursiveDir = Join-Path $fx '.fx/recursivedir'
    Write-Bytes (Join-Path $recursiveDir 'sub/y.txt') 'y'
    $deletes = @(
        @{ host = 'k'; glob = '~/.fx/emptydir'; why = 'an empty directory'; dirs = $true }
        @{ host = 'k'; glob = '~/.fx/fulldir'; why = 'a non-empty directory without recursive'; dirs = $true }
        @{ host = 'k'; glob = '~/.fx/recursivedir'; why = 'a stale directory'; dirs = $true; recursive = $true }
    )
    $registry = Join-Path $root 'reg-dirs.json'
    New-RegistryFile $registry @() $deletes
    $audit = Invoke-Std @('--home', $fx, '--registry', $registry, '--overlay-file', $overlay)
    Assert-True ($audit.Text -match 'stale dir: .*recursivedir \(1 files\)' -and (Test-Path -LiteralPath $recursiveDir)) 'audit should list a stale directory without removing it'
    $apply = Invoke-Std @('--home', $fx, '--registry', $registry, '--overlay-file', $overlay, '--apply')
    Assert-True ((-not (Test-Path -LiteralPath $emptyDir)) -and (-not (Test-Path -LiteralPath $recursiveDir))) 'dirs rows should remove an empty directory and a recursive one'
    Assert-True ((Test-Path -LiteralPath (Join-Path $fullDir 'sub/x.txt')) -and $apply.Text -match 'skipped: .*fulldir is not empty') 'a non-empty directory without recursive must be kept'

    # --- json: edit-items ----------------------------------------------------------------------
    $catalogFile = Join-Path $fx '.fx/catalog.json'
    $catalogText = '{"models":[{"slug":"keep-a","vis":"list","patch":"x","lvl":["low"],"dlvl":"medium"},{"slug":"azure-one","vis":"hide","patch":"x","lvl":["low"],"dlvl":"medium"},{"slug":"coding-two","vis":"hide","patch":"x","lvl":["low"]},"plain",{"slug":"fx-default","vis":"list","patch":"x"}],"other":1}'
    Write-Bytes $catalogFile $catalogText
    $catalogRows = @(
        @{ host = 'e'; file = '~/.fx/catalog.json'; format = 'json'; op = 'edit-items'; key = @('models'); delete = @('patch') }
        @{ host = 'e'; file = '~/.fx/catalog.json'; format = 'json'; op = 'edit-items'; key = @('models'); where = @{ field = 'slug'; prefix = @('azure-', 'coding-') }; set = [ordered]@{ vis = 'list'; lvl = @(); note = 'for {provider}' }; delete = @('dlvl') }
        @{ host = 'e'; file = '~/.fx/catalog.json'; format = 'json'; op = 'edit-items'; key = @('models'); where = @{ field = 'slug'; equals = 'fx-default' }; set = @{ label = '{ladder.default}' } }
        @{ host = 'e'; file = '~/.fx/catalog.json'; format = 'json'; op = 'edit-items'; key = @('models'); where = @{ field = 'slug'; equals = @('nothing-like-this') }; set = @{ vis = 'x' } }
        @{ host = 'e'; file = '~/.fx/catalog.json'; format = 'json'; op = 'edit-items'; key = @('absent'); set = @{ vis = 'x' } }
    )
    $catalogRegistry = Join-Path $root 'reg-edit-items.json'
    New-RegistryFile $catalogRegistry $catalogRows
    $catalogArgs = @('--home', $fx, '--registry', $catalogRegistry, '--overlay-file', $overlay)
    $catalogSha = Get-Sha $catalogFile
    $audit = Invoke-Std $catalogArgs
    Assert-True ($audit.Exit -eq 0 -and (Get-Sha $catalogFile) -eq $catalogSha) "edit-items audit must not write: $($audit.Text)"
    Assert-True ($audit.Text -match '\[e\] edit-items models: drift \(4 of 4 matching items changed\)') "audit should count every dict item for a row without where: $($audit.Text)"
    Assert-True ($audit.Text -match '\[e\] edit-items models: drift \(2 of 2 matching items changed\)') "audit should count the prefix matches: $($audit.Text)"
    Assert-True ($audit.Text -match '\[e\] edit-items models: drift \(1 of 1 matching items changed\)') 'audit should count the equals match'
    Assert-True ($audit.Text -match '\[e\] edit-items models: current \(no matching items\)') 'a where that matches nothing is current, not drift'
    Assert-True ($audit.Text -match '\[e\] edit-items absent: no-match \(no such list\)') 'a missing list is not drift'
    $apply = Invoke-Std ($catalogArgs + '--apply')
    Assert-True ($apply.Exit -eq 0 -and $apply.Text -match 'files written=1') "edit-items apply failed: $($apply.Text)"
    $catalog = Read-Raw $catalogFile | ConvertFrom-Json
    Assert-True (@($catalog.models).Count -eq 5 -and $catalog.models[3] -ceq 'plain') 'edit-items must leave non-dict items alone'
    Assert-True (@($catalog.models | Where-Object { $_ -isnot [string] -and $null -ne $_.PSObject.Properties['patch'] }).Count -eq 0) 'the unfiltered delete must reach every dict item'
    Assert-True ($catalog.models[0].vis -ceq 'list' -and $catalog.models[0].dlvl -ceq 'medium' -and @($catalog.models[0].lvl).Count -eq 1) 'items outside where must keep their fields'
    Assert-True ($catalog.models[1].vis -ceq 'list' -and @($catalog.models[1].lvl).Count -eq 0 -and $null -eq $catalog.models[1].PSObject.Properties['dlvl'] -and $catalog.models[1].note -ceq 'for fx-prov') 'prefix match should set, empty a list, add a templated field and delete one'
    Assert-True ($catalog.models[2].vis -ceq 'list' -and $catalog.models[2].note -ceq 'for fx-prov') 'a second prefix match was not edited'
    Assert-True ($catalog.models[4].label -ceq 'fx-default' -and $catalog.models[4].vis -ceq 'list') 'equals match with a ladder token wrong'
    Assert-True ($catalog.other -eq 1) 'keys beside the list must be untouched'
    $again = Invoke-Std ($catalogArgs + '--apply')
    Assert-True ($again.Exit -eq 0 -and $again.Text -match 'files written=0' -and @($again.Lines | Where-Object { $_ -match '^changed ' }).Count -eq 0) "a second edit-items apply must write nothing: $($again.Text)"
    Assert-True ((Invoke-Std ($catalogArgs + '--check')).Exit -eq 0) '--check after edit-items should be clean'
    $badEdits = @(
        @{ Row = @{ host = 'v'; file = '~/x.toml'; format = 'toml'; op = 'edit-items'; key = @('a'); set = @{ b = 1 } }; Match = 'edit-items is json/jsonc only' }
        @{ Row = @{ host = 'v'; file = '~/x.json'; format = 'json'; op = 'edit-items'; key = @('a') }; Match = 'needs a non-empty set object' }
        @{ Row = @{ host = 'v'; file = '~/x.json'; format = 'json'; op = 'edit-items'; key = @('a'); set = @{ b = 1 }; delete = @('b') }; Match = 'both set and deleted' }
        @{ Row = @{ host = 'v'; file = '~/x.json'; format = 'json'; op = 'edit-items'; key = @('a'); set = @{ b = 1 }; where = @{ field = 'slug' } }; Match = 'where needs field' }
        @{ Row = @{ host = 'v'; file = '~/x.json'; format = 'json'; op = 'edit-items'; key = @('a', '*'); set = @{ b = 1 } }; Match = '\* is not allowed as the last key part of edit-items' }
        @{ Row = @{ host = 'v'; file = '~/x.json'; format = 'json'; op = 'edit-items'; key = @('a'); set = @{ b = '{ladder.nope}' } }; Match = "unknown ladder role 'nope'" }
    )
    foreach ($case in $badEdits) {
        $bad = Invoke-Std @('--home', $fx, '--registry', (New-ProbeRows $case.Row), '--overlay-file', $overlay)
        Assert-True ($bad.Exit -eq 2 -and $bad.Text -match $case.Match) "edit-items row should be refused with '$($case.Match)': $($bad.Text)"
    }

    # --- secrecy over the whole run ----------------------------------------------------------
    Assert-True (-not (($script:allOutput -join "`n").Contains($secret))) 'a secret beside a managed key reached the output'
} finally {
    $env:AGENTHUB_OVERLAY = $savedOverlayEnv
    if ($null -eq $savedOverlayEnv) { Remove-Item Env:\AGENTHUB_OVERLAY -ErrorAction SilentlyContinue }
    foreach ($link in $links) {
        if (Test-Path -LiteralPath $link) {
            try { [IO.Directory]::Delete($link) } catch { try { [IO.File]::Delete($link) } catch { } }
        }
    }
    Remove-Item -LiteralPath $root -Recurse -Force -Confirm:$false -ErrorAction SilentlyContinue
}

Write-Host "Test-AgentStandard: passed=$script:passed failed=$($script:failed.Count)"
foreach ($failure in $script:failed) { Write-Host "  FAIL: $failure" }
Write-Host "RESULT: $script:passed passed, $($script:failed.Count) failed"
if ($script:failed.Count -gt 0) { exit 1 }
exit 0
