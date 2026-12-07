# Opt-in Codex CLI session through the AgentHub Responses-compatible gateway (Qwen4).
# This profile keeps the user's normal CODEX_HOME, plugins, and model default intact.
$ErrorActionPreference = 'Stop'

$profileHome = Join-Path $env:LOCALAPPDATA 'AgentHub\codex-qwen4'
$legacyHome = Join-Path $env:LOCALAPPDATA 'AgentHub\codex-inkling'
$configPath = Join-Path $profileHome 'config.toml'
$expectedConfig = @'
model = "qwen4-35b-uncensored"
model_reasoning_effort = "high"
model_provider = "agenthub-qwen4"
model_context_window = 262144
model_auto_compact_token_limit = 196608

[model_providers.agenthub-qwen4]
name = "AgentHub Qwen4 Gateway"
base_url = "https://inference.shtrial.com/v1"
env_key = "AGENTHUB_INFERENCE_KEY"
wire_api = "responses"

[windows]
sandbox = "mxc"
'@
$expectedConfig = $expectedConfig.Trim() + [Environment]::NewLine
# Earlier Qwen4 profiles are safe to upgrade in place. Without the [windows] sandbox, `codex exec`
# on Windows rejects every shell command, so the model cannot read or edit anything.
$noSandbox = $expectedConfig -replace '\r?\n\[windows\]\r?\nsandbox = "mxc"', ''
$noLimits = $noSandbox -replace '(?m)^model_(context_window|auto_compact_token_limit) = \d+\r?\n', ''
$priorConfigs = @($noSandbox, $noLimits) | ForEach-Object { $_.Replace("`r`n", "`n").Trim() }
$legacyConfig = @'
model = "inkling-mini-uncensored"
model_reasoning_effort = "medium"
model_provider = "agenthub-inkling"

[model_providers.agenthub-inkling]
name = "AgentHub Inkling Gateway"
base_url = "https://inference.shtrial.com/v1"
env_key = "AGENTHUB_INFERENCE_KEY"
wire_api = "responses"
'@

$key = [Environment]::GetEnvironmentVariable('AGENTHUB_INFERENCE_KEY', 'User')
if (-not $key) { $key = [Environment]::GetEnvironmentVariable('AGENTHUB_INFERENCE_KEY', 'Process') }
if (-not $key) { throw 'AGENTHUB_INFERENCE_KEY is not available in the user or process environment.' }

if (-not (Test-Path -LiteralPath $profileHome -PathType Container)) {
    New-Item -ItemType Directory -Path $profileHome -Force | Out-Null
}
if (Test-Path -LiteralPath $configPath -PathType Leaf) {
    $existingConfig = [IO.File]::ReadAllText($configPath)
    $normExisting = $existingConfig.Replace("`r`n", "`n").Trim()
    if ($normExisting -cne $expectedConfig.Replace("`r`n", "`n").Trim()) {
        if ($normExisting -ceq $legacyConfig.Replace("`r`n", "`n").Trim() -or $priorConfigs -ccontains $normExisting) {
            # CORE-240: migrate the known retired Inkling profile to the Qwen4 profile.
            [IO.File]::WriteAllText($configPath, $expectedConfig, [Text.UTF8Encoding]::new($false))
        } else {
            throw "Isolated Codex Qwen4 profile has unexpected config and was left unchanged: $configPath"
        }
    }
} else {
    $migrated = $false
    $legacyPath = Join-Path $legacyHome 'config.toml'
    if (Test-Path -LiteralPath $legacyPath -PathType Leaf) {
        $normLegacy = ([IO.File]::ReadAllText($legacyPath)).Replace("`r`n", "`n").Trim()
        if ($normLegacy -ceq $legacyConfig.Replace("`r`n", "`n").Trim() -or $normLegacy -ceq $expectedConfig.Replace("`r`n", "`n").Trim()) {
            $migrated = $true
        }
    }
    [IO.File]::WriteAllText($configPath, $expectedConfig, [Text.UTF8Encoding]::new($false))
    if ($migrated) { Remove-Item -LiteralPath $legacyHome -Recurse -Force }
}

$previousCodeXHome = [Environment]::GetEnvironmentVariable('CODEX_HOME', 'Process')
$previousKey = [Environment]::GetEnvironmentVariable('AGENTHUB_INFERENCE_KEY', 'Process')
try {
    $env:CODEX_HOME = $profileHome
    $env:AGENTHUB_INFERENCE_KEY = $key
    & codex exec --ephemeral @args
    exit $LASTEXITCODE
}
finally {
    [Environment]::SetEnvironmentVariable('CODEX_HOME', $previousCodeXHome, 'Process')
    [Environment]::SetEnvironmentVariable('AGENTHUB_INFERENCE_KEY', $previousKey, 'Process')
}
