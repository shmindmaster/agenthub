#Requires -Version 7
<#
The user environment variable is the only source for provider keys that
scripts/sync_inference_providers.py writes. Hosts that accept a reference get a
reference; ZCode and Copilot store a value, so a sync rewrites each known
provider's key from its variable. Synthetic profile and synthetic keys only.

Run: pwsh -NoProfile -File tests/Test-InferenceKeySource.ps1
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$repoRoot = [IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot))
$python = (Get-Command python -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$script = @'
import json, sys, tempfile
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import sync_inference_providers as s

keys = {"AGENTHUB_INFERENCE_KEY": "new-hub", "OPENAI_API_KEY": "new-openai",
        "OPENROUTER_API_KEY": "new-router", "OPENCODE_GO_API_KEY": "new-go",
        "AWS_BEARER_TOKEN_BEDROCK": "new-aws"}
s.read_user_scope_env = lambda name: keys.get(name, "")
passed = failed = 0
def report(name, ok):
    global passed, failed
    passed += ok; failed += not ok
    print(("PASS: " if ok else "FAIL: ") + name)

report("user-scope value wins over a stale process value",
       (s.os.environ.__setitem__("OPENAI_API_KEY", "stale") or s.read_key("OPENAI_API_KEY")) == "new-openai")
report("lookalike domains get no key", all(s.key_env_for(u) is None for u in (
    "https://api.openai.com.example.net/v1", "https://evilopenrouter.ai/v1",
    "http://api.openai.com/v1", "https://bedrock-runtime.example.net/x")))
report("endpoints map to their variables", [s.key_env_for(u) for u in (
    "https://bedrock-runtime.us-east-1.amazonaws.com/anthropic",
    "https://opencode.ai/inference/go/openai/v1", None)] ==
    ["AWS_BEARER_TOKEN_BEDROCK", "OPENCODE_GO_API_KEY", None])

spec = {"provider": {"id": "hub", "displayName": "Hub", "baseUrl": "https://hub.example/v1",
                     "credentialEnv": "AGENTHUB_INFERENCE_KEY"}, "models": []}
with tempfile.TemporaryDirectory() as tmp:
    home = Path(tmp)
    z = home / ".zcode" / "v2" / "provider_config.json"
    def rule(pid, base, template=None):
        r = {"providerId": pid, "config": {"access": {"type": "api-key", "apiKey": "old"}}}
        if base: r["config"]["api"] = {"baseUrl": base}
        if template: r["templateId"] = template
        return r
    s.write_json(z, {"config": {"providerOrder": [], "providerConfigRules": {"providerRules": [
        rule("openrouter", None, "openrouter"),
        rule("bedrock", "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1"),
        rule("mystery", "https://llm.example.org/v1")]}}})
    audit = s.sync_zcode(spec, home, home, home, False, "new-hub")
    report("zcode audit names stale providers", audit["staleKeyProviders"] == ["openrouter", "bedrock"])
    report("zcode audit writes nothing", "new-" not in z.read_text(encoding="utf-8"))
    s.sync_zcode(spec, home, home, home, True, "new-hub")
    got = {r["providerId"]: r["config"]["access"]["apiKey"]
           for r in s.load_json(z)["config"]["providerConfigRules"]["providerRules"]}
    report("zcode apply rewrites known keys and leaves unknown ones",
           got == {"openrouter": "new-router", "bedrock": "new-aws", "mystery": "old", "hub": "new-hub"})
    report("zcode is then current", s.sync_zcode(spec, home, home, home, False, "new-hub")["status"] == "current")

    c = home / ".copilot" / "providers.json"
    s.write_json(c, {"providers": [{"name": "go", "baseUrl": "https://opencode.ai/inference/go/openai/v1",
                                    "apiKey": "old"}], "models": []})
    s.set_owner_only_acl = lambda path: None
    result = s.sync_copilot(spec, home, home, home, True, "new-hub")
    report("copilot apply rewrites a hand-added provider key",
           result["refreshedKeys"] == ["go"] and '"new-go"' in c.read_text(encoding="utf-8"))
    report("copilot results carry no key values", "new-" not in json.dumps(result))

with tempfile.TemporaryDirectory() as tmp:
    home = Path(tmp)
    c = home / ".cline" / "data" / "settings" / "providers.json"
    s.write_json(c, {"providers": {"openai-compatible": {"settings": {"apiKey": "old", "baseUrl": "https://hub.example/v1", "model": "kept"}}}})
    s.load_spec = lambda root: spec
    rows = s.run_key_refresh(home, home, True, {"cline", "zcode"})
    settings = s.load_json(c)["providers"]["openai-compatible"]["settings"]
    report("keys-only rewrites the catalog endpoint key and nothing else",
           settings == {"apiKey": "new-hub", "baseUrl": "https://hub.example/v1", "model": "kept"}
           and [r["status"] for r in rows] == ["absent", "applied"])

report("opencode gets a reference, never a file",
       s.build_opencode_provider(spec | {"hosts": {"opencode": {"headerTimeoutMs": 1}}})["settings"]["apiKey"]
       == "{env:AGENTHUB_INFERENCE_KEY}")
print(f"RESULT: {passed} passed, {failed} failed")
sys.exit(1 if failed else 0)
'@

$script | & $python - (Join-Path $repoRoot 'scripts')
exit $LASTEXITCODE
