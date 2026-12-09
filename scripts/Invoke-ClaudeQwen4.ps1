# Opt-in Claude Code session through the AgentHub Anthropic-compatible gateway.
# Gateway and model come from registry/inference-providers.json plus the private overlay.
# The Qwen4 backend must be available before invoking this launcher.
# Funding class: infra (never inherits Claude subscription or Anthropic API PAYG fallback).
# Native Claude login/settings remain untouched; ANTHROPIC_API_KEY is cleared for the child process.
$ErrorActionPreference = 'Stop'

. (Join-Path $PSScriptRoot 'lib\RegistryOverlay.ps1')
$spec = Read-AgentHubRegistryDocument -RepositoryRoot (Split-Path -Parent $PSScriptRoot) -Name 'inference-providers.json'
$provider = $spec.provider
# Pick the Qwen4 model by family, never by catalog position: the overlay lists other models first.
$model = @($spec.models | Where-Object { [string]$_.family -eq 'qwen4' })[0]
if (-not $model) { throw 'The model catalog has no model with family qwen4.' }
if (([uri]$provider.baseUrl).Host.EndsWith('.invalid')) {
    throw 'No gateway is configured. Point AGENTHUB_OVERLAY at an overlay with privacy/inference-providers.json.'
}

$names = @('ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_MAX_CONTEXT_TOKENS', 'CLAUDE_CODE_MAX_OUTPUT_TOKENS')
$previous = @{}
foreach ($name in $names) {
    $previous[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
}
try {
    # Scoped precedence (ENV-03): Process overrides User; User scope is never mutated.
    $keySource = 'process'
    $key = [Environment]::GetEnvironmentVariable('AGENTHUB_INFERENCE_KEY', 'Process')
    if (-not $key) {
        $keySource = 'user'
        $key = [Environment]::GetEnvironmentVariable('AGENTHUB_INFERENCE_KEY', 'User')
    }
    if (-not $key) {
        throw 'AGENTHUB_INFERENCE_KEY is not available in the process or user environment (refusing PAYG fallback).'
    }
    $env:ANTHROPIC_BASE_URL = $provider.anthropicBaseUrl
    # Explicitly clear ANTHROPIC_API_KEY in child process so 429/outage cannot fall back to PAYG.
    Remove-Item Env:ANTHROPIC_API_KEY -ErrorAction SilentlyContinue
    $env:ANTHROPIC_AUTH_TOKEN = $key
    $env:CLAUDE_CODE_MAX_CONTEXT_TOKENS = [string]$model.maxInputTokens
    $env:CLAUDE_CODE_MAX_OUTPUT_TOKENS = [string]$model.maxOutputTokens

    if ($env:AGENTHUB_LAUNCHER_DRY_RUN -eq '1') {
        $summary = [ordered]@{
            launcher = 'Invoke-ClaudeQwen4'
            fundingClass = 'infra'
            nativeAuthPreserved = $true
            autoPaygFallback = $false
            keyScope = $keySource
            anthropicBaseUrl = $env:ANTHROPIC_BASE_URL
            anthropicApiKeyCleared = (-not [bool]$env:ANTHROPIC_API_KEY)
            anthropicAuthTokenSet = [bool]$env:ANTHROPIC_AUTH_TOKEN
            model = $model.id
        }
        $summary | ConvertTo-Json -Compress
        exit 0
    }

    & claude --bare --model $model.id --effort $model.reasoning.default @args
    exit $LASTEXITCODE
}
finally {
    foreach ($name in $names) {
        [Environment]::SetEnvironmentVariable($name, $previous[$name], 'Process')
    }
}
