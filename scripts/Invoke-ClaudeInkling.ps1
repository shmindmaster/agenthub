# Opt-in Claude Code session through the AgentHub Anthropic-compatible gateway.
# The Inkling backend must be available before invoking this launcher.
# Use Claude Code's bearer-token variable for the gateway virtual key.
$ErrorActionPreference = 'Stop'

$names = @('ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_MAX_CONTEXT_TOKENS')
$previous = @{}
foreach ($name in $names) {
    $previous[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
}
try {
    $key = [Environment]::GetEnvironmentVariable('AGENTHUB_INFERENCE_KEY', 'User')
    if (-not $key) { $key = [Environment]::GetEnvironmentVariable('AGENTHUB_INFERENCE_KEY', 'Process') }
    if (-not $key) { throw 'AGENTHUB_INFERENCE_KEY is not available in the user or process environment.' }
    $env:ANTHROPIC_BASE_URL = 'https://inference.shtrial.com'
    Remove-Item Env:ANTHROPIC_API_KEY -ErrorAction SilentlyContinue
    $env:ANTHROPIC_AUTH_TOKEN = $key
    $env:CLAUDE_CODE_MAX_CONTEXT_TOKENS = '229376'
    & claude --bare --model inkling-mini-uncensored --effort medium @args
    exit $LASTEXITCODE
}
finally {
    foreach ($name in $names) {
        [Environment]::SetEnvironmentVariable($name, $previous[$name], 'Process')
    }
}
