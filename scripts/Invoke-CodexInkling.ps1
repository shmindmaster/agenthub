# Opt-in Codex CLI session through the AgentHub Responses-compatible gateway.
# This profile keeps the user's normal CODEX_HOME, plugins, and model default intact.
$ErrorActionPreference = 'Stop'

$profileHome = Join-Path $env:LOCALAPPDATA 'AgentHub\codex-inkling'
$configPath = Join-Path $profileHome 'config.toml'
$expectedConfig = @'
model = "inkling-mini-uncensored"
model_reasoning_effort = "medium"
model_provider = "agenthub-inkling"

[model_providers.agenthub-inkling]
name = "AgentHub Inkling Gateway"
base_url = "https://inference.shtrial.com/v1"
env_key = "AGENTHUB_INFERENCE_KEY"
wire_api = "responses"
'@
$expectedConfig = $expectedConfig.Trim() + [Environment]::NewLine

$key = [Environment]::GetEnvironmentVariable('AGENTHUB_INFERENCE_KEY', 'User')
if (-not $key) { $key = [Environment]::GetEnvironmentVariable('AGENTHUB_INFERENCE_KEY', 'Process') }
if (-not $key) { throw 'AGENTHUB_INFERENCE_KEY is not available in the user or process environment.' }

if (-not (Test-Path -LiteralPath $profileHome -PathType Container)) {
    New-Item -ItemType Directory -Path $profileHome -Force | Out-Null
}
if (Test-Path -LiteralPath $configPath -PathType Leaf) {
    $existingConfig = [IO.File]::ReadAllText($configPath)
    if ($existingConfig.Trim() -cne $expectedConfig.Trim()) {
        throw "Isolated Codex Inkling profile has unexpected config and was left unchanged: $configPath"
    }
} else {
    [IO.File]::WriteAllText($configPath, $expectedConfig, [Text.UTF8Encoding]::new($false))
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
