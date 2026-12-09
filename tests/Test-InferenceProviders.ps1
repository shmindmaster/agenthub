#Requires -Version 7
<#
.SYNOPSIS
  Tests for the unified Daytona inference gateway, GPU lifecycle helper,
  and additive multi-host inference provider rollout.
#>
$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$specPath = Join-Path $repoRoot 'registry' 'inference-providers.json'
$catalogPath = Join-Path $repoRoot 'scripts' 'daytona-inference' 'catalog.json'
$syncScript = Join-Path $repoRoot 'scripts' 'Sync-InferenceProviders.ps1'
# The public tree is under test. A maintainer's overlay must not change what these assertions read.
$previousOverlay = $env:AGENTHUB_OVERLAY
$env:AGENTHUB_OVERLAY = 'off'

function Assert-True([bool]$Condition, [string]$Message) {
    if (-not $Condition) { throw "ASSERTION FAILED: $Message" }
}

# 1. Validate canonical registry & catalog JSON + no embedded secrets/PII
$specRaw = Get-Content -LiteralPath $specPath -Raw -Encoding UTF8
Assert-True ($specRaw -notmatch 'sk-[A-Za-z0-9_-]{12,}|73\.166\.30\.102|0075feb8|11930d76') 'inference-providers.json must not contain secrets, owner IP, sandbox ID, or org ID'
$spec = $specRaw | ConvertFrom-Json
Assert-True ($spec.provider.id -eq 'agenthub-daytona') 'provider id must be agenthub-daytona'
foreach ($url in @($spec.provider.baseUrl, $spec.provider.mediaBaseUrl, $spec.provider.anthropicBaseUrl)) {
    Assert-True (([uri]$url).Host.EndsWith('.invalid')) "The public registry must hold a placeholder host, not $url"
}
Assert-True (-not $spec.provider.default) 'provider.default must be false'
Assert-True ($spec.provider.preserveExistingDefaults) 'preserveExistingDefaults must be true'
$aliases = @($spec.models | ForEach-Object id)
Assert-True ($aliases.Count -eq 1 -and $aliases[0] -eq 'example-model') 'The public registry carries one placeholder model'
Assert-True (@($spec.plannedModels).Count -eq 0) 'Obsolete planned model aliases must not reappear'

$catalog = Get-Content -LiteralPath $catalogPath -Raw -Encoding UTF8 | ConvertFrom-Json
Assert-True ($catalog.policy.maxGpuInstancesTotal -eq 2) 'maxGpuInstancesTotal must be 2'
Assert-True ($catalog.policy.spotOnly -eq $true) 'spotOnly must be true'
Assert-True ($catalog.policy.modelHostingAuthorization.retainedVolumes -contains 'llm-models') 'llm-models must be a retained volume'
Assert-True ($catalog.policy.mediaVolumeName -eq 'agenthub-media-weights') 'mediaVolumeName must be agenthub-media-weights'
Assert-True ($catalog.policy.mediaMountPath -eq '/mnt/media-weights') 'mediaMountPath must be /mnt/media-weights'
foreach ($url in @($catalog.policy.gatewayBaseUrl, $catalog.policy.gatewayMediaUrl, $catalog.policy.gatewayAdminUrl)) {
    Assert-True (([uri]$url).Host.EndsWith('.invalid')) "The public catalog must hold a placeholder host, not $url"
}
Assert-True ($catalog.roles.specialist.profiles.H200.snapshotName -eq 'agenthub-vllm-cuda-0-24-0-h200') 'H200 specialist snapshotName mismatch'
Assert-True ($catalog.roles.flagship.profiles.H200.snapshotName -eq 'agenthub-llama-cuda-h200') 'H200 flagship snapshotName mismatch'
Assert-True ($catalog.roles.engineering.engine -eq 'dual') 'engineering engine must be dual'
# 8003 since 2026-11-26: that is the port the live gateway alias is registered on. It must be the
# port gpu.py builds the preview link from, or `up` registers a backend nothing listens on.
Assert-True ($catalog.roles.engineering.port -eq 8003 -and $catalog.roles.engineering.flagshipPort -eq 8002) 'engineering ports must be 8003 and 8002'
Assert-True ($catalog.roles.engineering.flagshipEnabled -eq $false) 'engineering flagshipEnabled must be false while the Inkling flagship stays retired'
$gpuHelperRaw = Get-Content -LiteralPath (Join-Path $repoRoot 'scripts' 'daytona-inference' 'gpu.py') -Raw -Encoding UTF8
Assert-True ($gpuHelperRaw -match 'flagship_enabled\s*=' -and $gpuHelperRaw -match 'if flagship_enabled:\s*wait_for_sandbox_models') 'gpu.py must gate flagship port wait behind flagship_enabled so deferred Inkling does not hang up engineering'
Assert-True ($gpuHelperRaw -match [regex]::Escape('[v]llm\.entrypoints\.openai\.api_server')) 'gpu.py DEFAULT_ALIVE_PATTERN must recognize module-invoked vLLM servers'
Assert-True ($catalog.roles.engineering.profiles.MI355X.quantization -eq 'MXFP4+DFlash2') 'engineering MI355X quantization must record the MXFP4 + DFlash2 primary'
Assert-True ($catalog.roles.engineering.nativeRepo -eq 'amd/Qwen3.8-27B-Quark-AWQ-MXFP4') 'engineering must serve the Quark MXFP4 checkpoint'
Assert-True ($catalog.roles.engineering.aiter -eq $true) 'engineering must record AITER, which is what lifts the FP8 path from 42.9 to 81.2 tok/s'
Assert-True ($catalog.roles.engineering.toolCallParser -eq 'qwen3_coder' -and $catalog.roles.engineering.reasoningParser -eq 'qwen3') 'engineering must record the vLLM tool-call and reasoning parsers that make agent tool calls work'
# The native checkpoint has no auto_map and ships no Python, so --trust-remote-code only adds the risk
# of running third-party code next to the worker key. It must not creep back into the launch.
$engineeringRecipe = Get-Content -LiteralPath (Join-Path $repoRoot 'scripts' 'daytona-inference' 'recipes' 'serve-engineering-rocm-gfx950.sh') -Raw -Encoding UTF8
Assert-True ($engineeringRecipe -notmatch '--trust-remote-code') 'the native Qwen launch must not pass --trust-remote-code'
Assert-True ($engineeringRecipe -match '--enable-auto-tool-choice' -and $engineeringRecipe -match '--tool-call-parser') 'the native Qwen launch must keep tool calling enabled'
Assert-True ($catalog.roles.engineering.profiles.MI355X.maxModelLen -eq 262144 -and $catalog.roles.engineering.profiles.MI355X.ctxSize -eq 131072) 'engineering MI355X context must be 262144/131072'
Assert-True ($catalog.roles.engineering.profiles.MI355X.maxOutputTokens -eq 32768) 'engineering MI355X maxOutputTokens must be 32768'
Assert-True ($catalog.roles.media.engine -eq 'media-lab' -and $catalog.roles.media.port -eq 8189) 'media engine/port mismatch'
Assert-True ($catalog.roles.media.profiles.MI355X.backend -eq 'media-rocm-gfx950') 'media MI355X backend mismatch'

$caddySnippetPath = Join-Path $repoRoot 'scripts' 'daytona-inference' 'gateway' 'Caddyfile.snippet'
$caddySnippetRaw = Get-Content -LiteralPath $caddySnippetPath -Raw -Encoding UTF8
Assert-True ($caddySnippetRaw -notmatch 'sk-[A-Za-z0-9_-]{12,}|\b(?!127\.0\.0\.1\b)\d{1,3}(\.\d{1,3}){3}\b') 'Caddyfile.snippet must not contain secrets or owner IP'
Assert-True ($caddySnippetRaw -match '<OWNER_IP>' -and $caddySnippetRaw -match '<MEDIA_PREVIEW_URL>') 'Caddyfile.snippet must use <OWNER_IP> and <MEDIA_PREVIEW_URL> placeholders'
Assert-True ($caddySnippetRaw -match 'handle_path /v1/media/\*' -and $caddySnippetRaw -match '127\.0\.0\.1:4000') 'Caddyfile.snippet must route /v1/media/* and preserve 127.0.0.1:4000'

foreach ($recipeFile in @('serve-vllm-cuda.sh', 'serve-vllm-rocm-gfx950.sh')) {
    $recipeText = Get-Content -LiteralPath (Join-Path $repoRoot 'scripts' 'daytona-inference' 'recipes' $recipeFile) -Raw -Encoding UTF8
    Assert-True ($recipeText -match 'caches/vllm-') "$recipeFile must restore persisted vLLM JIT caches"
    Assert-True ($recipeText -match 'overlay2') "$recipeFile must include Sysbox overlay2 symlink workaround"
}

# 2. Python syntax + unit tests for reasoning_normalizer.py and gpu.py
$pyUnit = @'
import argparse, py_compile, sys, pathlib
repo = pathlib.Path(sys.argv[1])
for rel in [
    "scripts/sync_inference_providers.py",
    "scripts/daytona-inference/gpu.py",
    "scripts/daytona-inference/gateway/reasoning_normalizer.py",
]:
    py_compile.compile(str(repo / rel), doraise=True)

sys.path.insert(0, str(repo / "scripts/daytona-inference/gateway"))
from reasoning_normalizer import normalize_reasoning_payload

p1 = normalize_reasoning_payload({"model": "qwen3.8-27b-q8", "messages": []})
assert p1["reasoning_effort"] == "medium", p1
assert p1["extra_body"]["chat_template_kwargs"]["reasoning_effort"] == "medium"

p2 = normalize_reasoning_payload({"model": "qwen3.8-27b-q8", "reasoning_effort": "high", "messages": []})
assert p2["reasoning_effort"] == "medium", p2
assert p2["extra_body"]["chat_template_kwargs"]["reasoning_effort"] == "medium"

p3 = normalize_reasoning_payload({"model": "qwen3.8-27b-q8", "reasoning_effort": "xhigh", "messages": []})
assert p3["reasoning_effort"] == "xhigh", p3

p4 = normalize_reasoning_payload({"model": "inkling2-min-26b-q8-128k", "messages": []})
assert p4["reasoning_effort"] == "medium", p4
assert "extra_body" not in p4

p5 = normalize_reasoning_payload({"model": "other-model", "reasoning_effort": "high", "messages": []})
assert p5["reasoning_effort"] == "high", p5

for other in ("qwen4-35bx", "qwen3.8-27", "inkling2"):
    untouched = normalize_reasoning_payload({"model": other, "reasoning_effort": "high", "messages": []})
    assert untouched == {"model": other, "reasoning_effort": "high", "messages": []}, untouched
assert normalize_reasoning_payload({"model": "openai/qwen4-35b", "messages": []})["reasoning_effort"] == "high"

p6 = normalize_reasoning_payload(
    {
        "model": "qwen3.8-27b-q8",
        "instructions": "Base inst",
        "input": [
            {"role": "developer", "content": "Dev rule"},
            {"role": "user", "content": "Hi"},
            {"role": "system", "content": [{"type": "input_text", "text": "Late sys"}]},
        ],
    },
    call_type="responses",
)
assert p6["reasoning"]["effort"] == "medium", p6
assert p6["instructions"] == "Base inst\n\nDev rule\n\nLate sys", p6
assert len(p6["input"]) == 1 and p6["input"][0]["role"] == "user", p6

p7 = normalize_reasoning_payload(
    {
        "model": "qwen3.8-27b-q8",
        "messages": [
            {"role": "system", "content": "S1"},
            {"role": "user", "content": "U1"},
            {"role": "developer", "content": "S2"},
        ],
    }
)
assert len(p7["messages"]) == 2 and p7["messages"][0] == {"role": "system", "content": "S1\n\nS2"}, p7
assert p7["messages"][1]["role"] == "user", p7

def q4(extra, **kw):
    body = {"model": "qwen4-35b-example", "messages": [{"role": "user", "content": "U"}, {"role": "developer", "content": "late"}], **extra}
    return normalize_reasoning_payload(body, **kw)

for sent, want in [(None, "high"), ("medium", "high"), ("max", "xhigh"), ("minimal", "low"), ("xhigh", "xhigh")]:
    got = q4({} if sent is None else {"reasoning_effort": sent})
    assert got["reasoning_effort"] == want, (sent, got)
    assert got["extra_body"]["chat_template_kwargs"] == {"enable_thinking": True, "reasoning_effort": want}, got
assert q4({})["messages"][1] == {"role": "developer", "content": "late"}, "Qwen4 system messages must stay in place"
for off in [{"reasoning_effort": "none"}, {"reasoning_effort": "off"}, {"thinking": {"type": "disabled"}}, {"chat_template_kwargs": {"enable_thinking": False}}]:
    got = q4(dict(off))
    assert got["reasoning_effort"] == "none" and got["extra_body"]["chat_template_kwargs"] == {"enable_thinking": False}, (off, got)
    assert "thinking" not in got and "chat_template_kwargs" not in got, got
kept = q4({"chat_template_kwargs": {"preserve_thinking": False, "reasoning_effort": "low"}})
assert kept["extra_body"]["chat_template_kwargs"] == {"preserve_thinking": False, "enable_thinking": True, "reasoning_effort": "low"}, kept
assert q4({"output_config": {"effort": "max"}})["reasoning_effort"] == "xhigh"
fn_tool = {"type": "function", "name": "f"}
mixed = q4({"input": "x", "tools": [fn_tool, {"type": "web_search"}, {"type": "custom", "name": "apply_patch"}, {"type": "namespace", "name": "n"}], "tool_choice": {"type": "web_search"}})
assert [t["type"] for t in mixed["tools"]] == ["function", "namespace"] and mixed["tool_choice"] == "auto", mixed
hosted_only = q4({"input": "x", "tools": [{"type": "web_search"}], "tool_choice": "required"})
assert "tools" not in hosted_only and "tool_choice" not in hosted_only, hosted_only

# Codex long-session / Multi-Agent V2: rewrite agent_* Responses items for vLLM.
codex_hist = normalize_reasoning_payload(
    {
        "model": "qwen4-35b-example",
        "input": [
            {"type": "message", "role": "user", "content": "ping"},
            {"type": "agent_message", "text": "prior assistant reply"},
            {
                "type": "agent_message",
                "author": "/root",
                "recipient": "/root/child",
                "content": [
                    {"type": "input_text", "text": "Task header"},
                    {"type": "encrypted_content", "encrypted_content": "Do the work"},
                ],
            },
            {
                "type": "agent_reasoning",
                "summary": [{"type": "summary_text", "text": "plan"}],
            },
            {"type": "message", "role": "user", "content": "continue"},
        ],
    },
    call_type="responses",
)
assert [i["type"] for i in codex_hist["input"]] == [
    "message",
    "message",
    "message",
    "reasoning",
    "message",
], codex_hist
assert codex_hist["input"][1]["role"] == "assistant"
assert codex_hist["input"][1]["content"][0]["text"] == "prior assistant reply"
assert codex_hist["input"][2]["role"] == "user"
assert [p["text"] for p in codex_hist["input"][2]["content"]] == ["Task header", "Do the work"]
assert codex_hist["input"][3]["content"][0]["text"] == "plan"
# Real Fernet ciphertext must not be promoted into plaintext parts.
fernet = normalize_reasoning_payload(
    {
        "model": "qwen4-35b-example",
        "input": [
            {
                "type": "agent_message",
                "author": "/root",
                "recipient": "/root/child",
                "content": [
                    {"type": "encrypted_content", "encrypted_content": "gAAAAA-not-real-but-prefixed"},
                ],
            }
        ],
    },
    call_type="responses",
)
assert fernet["input"][0]["type"] == "message"
assert fernet["input"][0]["content"] == [{"type": "input_text", "text": ""}], fernet

# Qwen4 only: vLLM rejects input_image inside function_call_output. Lift those
# parts onto the following user message. Other aliases must leave them in place.
PROBE_URL = "https://example.test/probe.png"

def tool_image_input(output):
    return [
        {"type": "function_call", "call_id": "call_img", "name": "look", "arguments": "{}"},
        {
            "type": "function_call_output",
            "call_id": "call_img",
            "id": "fc_out_1",
            "status": "completed",
            "output": output,
        },
    ]

def lift_image(model, output):
    return normalize_reasoning_payload(
        {"model": model, "input": tool_image_input(output)},
        call_type="responses",
    )

mixed_out = [
    {"type": "input_text", "text": "synthetic probe"},
    {"type": "input_image", "image_url": PROBE_URL, "detail": "high"},
]
lifted = lift_image("qwen4-35b-example", mixed_out)
assert lifted["input"][1]["type"] == "function_call_output", lifted
assert lifted["input"][1]["call_id"] == "call_img"
assert lifted["input"][1]["id"] == "fc_out_1" and lifted["input"][1]["status"] == "completed"
assert lifted["input"][1]["output"] == [{"type": "input_text", "text": "synthetic probe"}], lifted
assert not any(
    isinstance(part, dict) and part.get("type") == "input_image"
    for part in lifted["input"][1]["output"]
)
assert lifted["input"][2]["type"] == "message" and lifted["input"][2]["role"] == "user", lifted
user_parts = lifted["input"][2]["content"]
assert user_parts[0]["type"] == "input_text" and "call_img" in user_parts[0]["text"], user_parts
assert user_parts[1] == {"type": "input_image", "image_url": PROBE_URL, "detail": "high"}, user_parts

missing_detail = lift_image(
    "qwen4-35b-example",
    [{"type": "input_image", "image_url": PROBE_URL}],
)
assert missing_detail["input"][1]["output"] == "[image moved to the following user message; 1 image part(s)]", missing_detail
assert missing_detail["input"][2]["content"][1] == {
    "type": "input_image",
    "image_url": PROBE_URL,
    "detail": "auto",
}, missing_detail

string_out = lift_image("qwen4-35b-example", "sunny")
assert string_out["input"] == tool_image_input("sunny"), string_out

text_only = [
    {"type": "input_text", "text": "Sunny"},
    {"type": "output_text", "text": "25C"},
]
text_list = lift_image("qwen4-35b-example", text_only)
assert text_list["input"] == tool_image_input(text_only), text_list

image_only = lift_image(
    "qwen4-35b-example",
    [{"type": "input_image", "image_url": PROBE_URL, "detail": "low"}],
)
assert image_only["input"][1]["output"] == "[image moved to the following user message; 1 image part(s)]", image_only
assert image_only["input"][2]["content"][1]["image_url"] == PROBE_URL
assert image_only["input"][2]["content"][1]["detail"] == "low"

nested = lift_image(
    "qwen4-35b-example",
    [{"type": "image_url", "image_url": {"url": PROBE_URL}}],
)
assert nested["input"][1]["output"] == "[image moved to the following user message; 1 image part(s)]", nested
assert nested["input"][2]["content"][1] == {
    "type": "input_image",
    "image_url": PROBE_URL,
    "detail": "auto",
}, nested

for untouched_model in ("qwen3.8-27b-example", "other-model"):
    kept = lift_image(untouched_model, mixed_out)
    assert kept["input"][1]["output"][1]["type"] == "input_image", (untouched_model, kept)
    assert kept["input"][1]["output"][1]["image_url"] == PROBE_URL
    assert len(kept["input"]) == 2, (untouched_model, kept)

# Parallel calls: tool outputs stay adjacent; the lifted images follow the whole run.
parallel = normalize_reasoning_payload(
    {
        "model": "qwen4-35b-example",
        "input": [
            {"type": "function_call", "call_id": "call_a", "name": "look", "arguments": "{}"},
            {"type": "function_call", "call_id": "call_b", "name": "look", "arguments": "{}"},
            {"type": "function_call_output", "call_id": "call_a",
             "output": [{"type": "input_image", "image_url": PROBE_URL}]},
            {"type": "function_call_output", "call_id": "call_b", "output": "plain text"},
            {"type": "function_call_output", "call_id": "call_c",
             "output": [{"type": "input_image", "image_url": PROBE_URL + "?c"}]},
            {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "next"}]},
        ],
    },
    call_type="responses",
)
p_types = [(i.get("type"), i.get("call_id") or i.get("role")) for i in parallel["input"]]
assert p_types == [
    ("function_call", "call_a"),
    ("function_call", "call_b"),
    ("function_call_output", "call_a"),
    ("function_call_output", "call_b"),
    ("function_call_output", "call_c"),
    ("message", "user"),
    ("message", "user"),
], p_types
lifted_parts = parallel["input"][5]["content"]
assert [p["type"] for p in lifted_parts] == ["input_text", "input_image", "input_text", "input_image"], lifted_parts
assert "call_a" in lifted_parts[0]["text"] and "call_c" in lifted_parts[2]["text"], lifted_parts
assert lifted_parts[3]["image_url"] == PROBE_URL + "?c", lifted_parts
assert parallel["input"][6]["content"][0]["text"] == "next", parallel

sys.path.insert(0, str(repo / "scripts/daytona-inference"))
import gpu

cat = gpu.load_catalog()

class FakeSb:
    def __init__(self, sid, name, gpu_count=1, gpu_type="H200", state="STARTED", created_at=None):
        self.created_at = created_at
        self.id = sid
        self.name = name
        self.gpu = gpu_count
        self.gpu_type = gpu_type
        self.state = state

# Authorization checks: no magic sandbox id, only the recorded two AMD roles
for fn, arg in [
    (gpu.protect_sandbox, FakeSb("h1", "unauthorized-box", gpu_type="H200")),
    (gpu.protect_sandbox, FakeSb("u1", "unknown-role", gpu_type="MI355X")),
    (gpu.protect_volume_name, "llm-models"),
]:
    raised = False
    try:
        fn(arg)
    except SystemExit:
        raised = True
    assert raised, f"Expected SystemExit for {fn.__name__}"

two = [FakeSb("1", "agenthub-engineering", gpu_type="MI355X"), FakeSb("2", "agenthub-media", gpu_type="MI355X")]
ok, detail = gpu.check_gpu_authorization(two, cat)
assert ok, detail
raised = False
try:
    gpu.enforce_gpu_limit(two + [FakeSb("3", "agenthub-engineering", gpu_type="MI355X")], {"agenthub-engineering"}, catalog=cat)
except SystemExit:
    raised = True
assert raised, "Expected SystemExit when launching a 3rd GPU instance"

raised = False
try:
    gpu.assert_gpu_authorization([FakeSb("x", "unauthorized-box", gpu_type="H200")], cat)
except SystemExit:
    raised = True
assert raised, "Expected SystemExit when an unauthorized GPU sandbox runs"

# Reusing an existing target sandbox passes cap
gpu.enforce_gpu_limit(two, {"agenthub-engineering"}, catalog=cat)

# Auto GPU selection across NVIDIA + AMD
cap = {"H200": {"spot": 10}, "MI355X": {"spot": 50}, "B200": {"spot": 0}, "B300": {"spot": 0}, "RTX-PRO-6000": {"spot": 20}, "H100": {"spot": 0}}
chosen_spec, prof_spec = gpu.select_gpu_for_role("specialist", "auto", cap, cat)
assert chosen_spec == "H200" and prof_spec["backend"] == "vllm-cuda"

cap_amd = {"H200": {"spot": 0}, "MI355X": {"spot": 12}, "B200": {"spot": 0}, "B300": {"spot": 0}, "RTX-PRO-6000": {"spot": 0}, "H100": {"spot": 0}}
chosen_amd, prof_amd = gpu.select_gpu_for_role("specialist", "auto", cap_amd, cat)
assert chosen_amd == "MI355X" and prof_amd["backend"] == "vllm-rocm-gfx950"

chosen_flag, prof_flag = gpu.select_gpu_for_role("flagship", "auto", cap_amd, cat)
assert chosen_flag == "MI355X" and prof_flag["backend"] == "llama-hip-gfx950" and prof_flag["quantization"] == "Q8_0"

# H200 flagship must NOT silently substitute Q6_K without explicit authorization
raised = False
try:
    gpu.select_gpu_for_role("flagship", "H200", cap, cat)
except SystemExit:
    raised = True
assert raised, "Expected SystemExit on H200 Q8_0 without Q6 fallback flag"

chosen_h200_q6, prof_h200_q6 = gpu.select_gpu_for_role("flagship", "H200", cap, cat, allow_q6_fallback=True)
assert chosen_h200_q6 == "H200" and prof_h200_q6["quantization"] == "Q6_K"
parsed_save = gpu.build_parser().parse_args(["save-cache", "specialist"])
assert parsed_save.command == "save-cache" and parsed_save.role == "specialist"

# Engineering & media roles (MI355X dual-slot + fallback + volume routing)
chosen_eng, prof_eng = gpu.select_gpu_for_role("engineering", "auto", cap_amd, cat)
assert chosen_eng == "MI355X" and prof_eng["backend"] == "engineering-rocm-gfx950"
assert prof_eng["maxModelLen"] == 262144 and prof_eng["ctxSize"] == 131072 and prof_eng["maxOutputTokens"] == 32768

chosen_media, prof_media = gpu.select_gpu_for_role("media", "auto", cap_amd, cat)
assert chosen_media == "MI355X" and prof_media["backend"] == "media-rocm-gfx950"

assert gpu.role_volume_spec("engineering", cat) == ("opencode-agent-weights", "/mnt/opencode-weights")
assert gpu.role_volume_spec("media", cat) == ("agenthub-media-weights", "/mnt/media-weights")

for argv_case, exp_cmd, exp_role in [
    (["up", "engineering", "--gpu", "MI355X"], "up", "engineering"),
    (["up", "media", "--gpu", "auto"], "up", "media"),
    (["down", "engineering"], "down", "engineering"),
    (["down", "media"], "down", "media"),
    (["extend", "engineering", "180"], "extend", "engineering"),
    (["extend", "media", "180"], "extend", "media"),
    (["save-cache", "engineering"], "save-cache", "engineering"),
]:
    parsed = gpu.build_parser().parse_args(argv_case)
    assert parsed.command == exp_cmd and parsed.role == exp_role
assert gpu.build_parser().parse_args(["retire-legacy-turbo", "--dry-run"]).command == "retire-legacy-turbo"
assert gpu.build_parser().parse_args(["caddy-media", "--dry-run"]).command == "caddy-media"

# Gated retire-legacy-turbo refusals + success
from datetime import datetime, timezone
gate_now = datetime(2026, 11, 25, 12, 0, tzinfo=timezone.utc)
raised = False
try:
    gpu.check_retire_legacy_turbo_gates([FakeSb("e1", "agenthub-engineering", state="STOPPED")], "https://inference.example.test/v1", "k")
except SystemExit:
    raised = True
assert raised, "retire-legacy-turbo must refuse when engineering is not STARTED"

def failing_flagship_probe(method, path, body):
    if path == "/models":
        return 200, {"data": [{"id": "qwen3.8-27b-q8"}, {"id": "inkling2-min-26b-q8-128k"}]}
    if body and body.get("model") == "inkling2-min-26b-q8-128k":
        return 503, {"error": "down"}
    return 200, {"choices": [{"message": {"content": "OK"}}]}

raised = False
try:
    gpu.check_retire_legacy_turbo_gates(
        [FakeSb("e1", "agenthub-engineering", state="STARTED", created_at="2026-11-25T01:00:00Z")],
        "https://inference.example.test/v1",
        "k",
        probe_fn=failing_flagship_probe,
        now=gate_now,
    )
except SystemExit:
    raised = True
assert raised, "retire-legacy-turbo must refuse when inkling2-min-26b-q8-128k fails live check"

def passing_probe(method, path, body):
    if path == "/models":
        return 200, {"data": [{"id": "qwen3.8-27b-q8"}, {"id": "inkling2-min-26b-q8-128k"}]}
    return 200, {"choices": [{"message": {"content": "OK"}}]}

# Engineering must also have been up for MIN_ENGINEERING_UPTIME_HOURS: a passing live check on a young box is not enough
assert gpu.MIN_ENGINEERING_UPTIME_HOURS == 6
for label, created in [("5h59m old", "2026-11-25T06:01:00Z"), ("no createdAt", None), ("unreadable createdAt", "yesterday-ish")]:
    try:
        gpu.check_retire_legacy_turbo_gates(
            [FakeSb("e1", "agenthub-engineering", state="STARTED", created_at=created)],
            "https://inference.example.test/v1",
            "k",
            probe_fn=passing_probe,
            now=gate_now,
        )
    except SystemExit as exc:
        assert "retire-legacy-turbo" in str(exc), exc
        continue
    raise AssertionError(f"retire-legacy-turbo must refuse an engineering box that is {label}")

eng_ok = gpu.check_retire_legacy_turbo_gates(
    [FakeSb("e1", "agenthub-engineering", state="STARTED", created_at="2026-11-25T06:00:00+00:00")],
    "https://inference.example.test/v1",
    "k",
    probe_fn=passing_probe,
    now=gate_now,
)
assert eng_ok.id == "e1"

# Caddyfile rendering and site-block upsert preserving unrelated sites
rendered_site = gpu.render_caddyfile_site_block(
    "203.0.113.10",
    "inf-key-test",
    "https://8189-test.daytonaproxy01.net",
    "prev-tok-test",
    "gw-tok-test",
)
assert "handle_path /v1/media/*" in rendered_site
assert "comfy.example.invalid {" in rendered_site and "inference.example.invalid {" in rendered_site and "<" not in rendered_site and "forward_auth 127.0.0.1:3000" in rendered_site and "rewrite * /comfy{uri}" in rendered_site
assert "x-daytona-preview-token prev-tok-test" in rendered_site
assert 'Authorization "Bearer gw-tok-test"' in rendered_site
assert "reverse_proxy 127.0.0.1:4000" in rendered_site
existing_caddy = "other.example.com {\n  respond \"hi\" 200\n}\n\ninference.example.invalid {\n  respond \"old\" 200\n}\n"
merged_caddy = gpu.upsert_caddy_site_block(existing_caddy, "inference.example.invalid", rendered_site)
assert "other.example.com" in merged_caddy and "old" not in merged_caddy and "handle_path /v1/media/*" in merged_caddy

# Spend guards: TTL is always set and capped; media boxes never adopt another sandbox or a snapshot that cannot exist
assert gpu.ttl_minutes("1") == 1 and gpu.ttl_minutes("480") == 480
for bad_ttl in ("0", "-5", "481", "abc"):
    try:
        gpu.ttl_minutes(bad_ttl)
    except argparse.ArgumentTypeError:
        continue
    raise AssertionError(f"ttl {bad_ttl} must be refused")
try:
    gpu.build_parser().parse_args(["up", "media", "--ttl", "0"])
    raise AssertionError("up --ttl 0 must be refused")
except SystemExit:
    pass
assert gpu.build_parser().parse_args(["up", "media"]).ttl == cat["policy"]["defaultTtlMinutes"]
assert cat["roles"]["media"]["legacySandboxNames"] == []
assert all("snapshotName" not in prof for prof in cat["roles"]["media"]["profiles"].values())
for image_key, image_spec in cat["images"].items():
    if "dockerfile" in image_spec:
        assert (pathlib.Path(gpu.__file__).parent / image_spec["dockerfile"]).is_file(), f"{image_key} dockerfile missing"

# The public catalog is refused for anything that creates or routes; an overlay catalog replaces it
import json as _cat_json, os as _os, tempfile
try:
    gpu.require_configured_catalog(cat)
    raise AssertionError("the placeholder catalog must be refused")
except SystemExit as exc:
    assert "privacy/daytona-catalog.json" in str(exc), exc
with tempfile.TemporaryDirectory() as overlay_dir:
    private = _cat_json.loads(_cat_json.dumps(cat))
    private["policy"]["gatewayAdminUrl"] = "https://inference.example.test"
    pathlib.Path(overlay_dir, "privacy").mkdir()
    pathlib.Path(overlay_dir, "privacy", "daytona-catalog.json").write_text(_cat_json.dumps(private), encoding="utf-8")
    _os.environ["AGENTHUB_OVERLAY"] = overlay_dir
    try:
        loaded = gpu.load_catalog()
        assert gpu.gateway_host(loaded) == "inference.example.test", loaded["policy"]
        gpu.require_configured_catalog(loaded)
    finally:
        _os.environ["AGENTHUB_OVERLAY"] = "off"
assert gpu.gateway_host(gpu.load_catalog()) == "inference.example.invalid"

# Media client: server-chosen names cannot leave the output directory; the Bearer key only goes to https
sys.path.insert(0, str(repo / "packages/media-studio/scripts"))
import daytona_media_client as mc

for bad_name in ("../x.png", "..\\x.png", "/etc/passwd", "C:\\x.png", "a/b.png", "", ".hidden", "x..png"):
    try:
        mc._safe_name(bad_name, "output name")
    except RuntimeError:
        continue
    raise AssertionError(f"unsafe name accepted: {bad_name!r}")
assert mc._safe_name("scene-01_v2.png", "output name") == "scene-01_v2.png"
assert mc.DEFAULT_MEDIA_URL == mc.PLACEHOLDER_MEDIA_URL
try:
    mc.MediaApiClient.from_gateway(token="k")
    raise AssertionError("an unconfigured gateway must be refused")
except RuntimeError as exc:
    assert "no media gateway configured" in str(exc), exc
try:
    mc.MediaApiClient.from_gateway("http://inference.example.test/v1/media", "k")
    raise AssertionError("plain http gateway must be refused")
except RuntimeError:
    pass
assert mc.MediaApiClient.from_gateway("https://inference.example.test/v1/media/", "k").base_url.endswith("/v1/media")

# Transient connection errors are retried; refusals and writes behind a 5xx are not
import io
class FakeHttpResp:
    def __init__(self, body): self.body = body
    def __enter__(self): return self
    def __exit__(self, *exc): return False
    def read(self): return self.body

real_urlopen, real_retry_sleep = mc.urllib.request.urlopen, mc.RETRY_SLEEP_SECONDS
mc.RETRY_SLEEP_SECONDS = 0
retry_client = mc.MediaApiClient("https://inference.example.test/v1/media", "k")
seen = {"n": 0}
def flaky_open(req, timeout=None):
    seen["n"] += 1
    if seen["n"] < 3:
        raise mc.urllib.error.URLError("tls handshake")
    return FakeHttpResp(b'{"ok": true}')
mc.urllib.request.urlopen = flaky_open
assert retry_client.request("POST", "/v1/jobs", {"type": "image"}) == {"ok": True} and seen["n"] == 3
def refused_open(req, timeout=None):
    seen["n"] += 1
    raise mc.urllib.error.HTTPError(req.full_url, 401, "no", {}, io.BytesIO(b"unauthorized"))
seen["n"] = 0
mc.urllib.request.urlopen = refused_open
try:
    retry_client.request("GET", "/v1/info")
    raise AssertionError("401 must raise")
except RuntimeError as exc:
    assert "401" in str(exc) and seen["n"] == 1
def bad_gateway_open(req, timeout=None):
    seen["n"] += 1
    raise mc.urllib.error.HTTPError(req.full_url, 502, "bad", {}, io.BytesIO(b"bad gateway"))
mc.urllib.request.urlopen = bad_gateway_open
seen["n"] = 0
try:
    retry_client.request("GET", "/v1/info")
except RuntimeError:
    pass
assert seen["n"] == mc.REQUEST_ATTEMPTS
seen["n"] = 0
try:
    retry_client.request("POST", "/v1/jobs", {"type": "image"})
except RuntimeError:
    pass
assert seen["n"] == 1
mc.urllib.request.urlopen, mc.RETRY_SLEEP_SECONDS = real_urlopen, real_retry_sleep

class FakeMediaClient:
    def __init__(self, payload):
        self.payload = payload
        self.calls = 0
    def request(self, method, path, body=None, raw=False, timeout=120):
        self.calls += 1
        return self.payload

with tempfile.TemporaryDirectory() as td:
    td_path = pathlib.Path(td)
    good = b"media-bytes"
    import hashlib
    item = {"name": "a.png", "size": len(good), "sha256": hashlib.sha256(good).hexdigest()}
    fake = FakeMediaClient(good)
    job = {"id": "job1", "outputs": [item]}
    accepted = mc.pull_verified_outputs(fake, job, td_path / "o")
    assert (td_path / "o" / "a.png").read_bytes() == good and not list((td_path / "o").glob("*.part"))
    assert mc.scene_is_complete({"status": "done", "files": accepted}, td_path / "o")
    (td_path / "o" / "a.png").write_bytes(b"tampered")
    assert not mc.scene_is_complete({"status": "done", "files": accepted}, td_path / "o")
    # a corrupt download is refused and leaves nothing behind
    bad_fake = FakeMediaClient(b"wrong")
    (td_path / "o" / "a.png").unlink()
    try:
        mc.pull_verified_outputs(bad_fake, job, td_path / "o")
        raise AssertionError("size/hash mismatch must raise")
    except RuntimeError:
        pass
    assert not (td_path / "o" / "a.png").exists()
    try:
        mc.pull_verified_outputs(fake, {"id": "job1", "outputs": [{**item, "name": "../escape.png"}]}, td_path / "o")
        raise AssertionError("traversal name must raise")
    except RuntimeError:
        pass
    assert not (td_path / "escape.png").exists()

# gpu.py prefill media: on-box script logic (offline)
import importlib.util, io, os, types, urllib.request, contextlib, json as _json
spec = importlib.util.spec_from_file_location("prefill_media", repo / "scripts/daytona-inference/recipes/prefill-media.py")
pm = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pm)
models_doc = {"installed": [
    {"repo": "a/whole", "revision": "r1", "files": []},
    {"repo": "b/pick", "revision": "r2", "files": [{"path": "x/one.safetensors"}, {"path": "x/two.safetensors"}, {"path": "x/one.safetensors"}]},
    {"repo": "c/mixed", "revision": "r3", "files": [{"path": "f.bin", "repo": "d/other", "revision": "r4"}]},
]}
specs = pm.build_specs(models_doc)
assert specs == [("a/whole", "r1", ""), ("b/pick", "r2", "x/one.safetensors"), ("b/pick", "r2", "x/two.safetensors"), ("d/other", "r4", "f.bin")], specs
picked, missing = pm.select_files("b/pick", {"x/one.safetensors": 5, "extra": 9}, ["x/one.safetensors", "x/two.safetensors"])
assert picked == {"x/one.safetensors": 5} and missing == ["x/two.safetensors"]
whole, none_missing = pm.select_files("Zyphra/ZONOS3-Mini", {"model.safetensors": 1, "web/index.html": 2, "gguf/a.gguf": 3, "old.bin": 4, "autoencoder/heads/full_mr/w": 5}, [""])
assert whole == {"model.safetensors": 1} and none_missing == [], whole
handler = pm.DropAuthOnNewHost()
orig_req = urllib.request.Request("https://huggingface.co/a/b/resolve/r/f", headers={"Authorization": "Bearer secret-token-value"})
cross = handler.redirect_request(orig_req, None, 302, "Found", {}, "https://cdn.example.net/signed?x=1")
assert cross is not None and not any(k.lower() == "authorization" for k in cross.headers)
same = handler.redirect_request(orig_req, None, 302, "Found", {}, "https://huggingface.co/other/path")
assert same is not None and any(k.lower() == "authorization" for k in same.headers)

# gpu.py prefill media: box lifecycle with a fake Daytona (offline)
class FakeProc:
    def __init__(self, box): self.box = box
    def exec(self, cmd, timeout=None):
        self.box.cmds.append(cmd)
        if self.box.exec_error and cmd.startswith("cat /tmp/prefill.log"):
            raise RuntimeError("exec boom")
        if cmd.startswith("cat /tmp/prefill.log"):
            return types.SimpleNamespace(result=self.box.log, exit_code=0)
        return types.SimpleNamespace(result="", exit_code=0)

class FakeFs:
    def __init__(self, box): self.box = box
    def upload_file(self, data, path): self.box.uploads[path] = data

class FakeBox:
    def __init__(self, log, exec_error=False):
        self.id = "prefill-box-1"
        self.log, self.exec_error = log, exec_error
        self.cmds, self.uploads, self.deleted = [], {}, False
        self.process, self.fs = FakeProc(self), FakeFs(self)
    def delete(self, timeout=None): self.deleted = True

class FakeV0:
    def __init__(self, box):
        self.box, self.params = box, None
        self.volume = types.SimpleNamespace(get=lambda name, create=False: types.SimpleNamespace(name=name, id="vol-1", state="READY"))
    def create(self, params, **kw):
        self.params = params
        return self.box

class FakeApp:
    def __init__(self, box): self.v0, self.closed = FakeV0(box), False
    def close(self): self.closed = True

class Rec:
    def __init__(self, **kw): self.__dict__.update(kw)

fake_v0_mod = types.ModuleType("daytona.v0")
fake_v0_mod.CreateSandboxFromImageParams = Rec
fake_v0_mod.Resources = Rec
fake_v0_mod.VolumeMount = Rec
saved_mods = {k: sys.modules.get(k) for k in ("daytona", "daytona.v0")}
sys.modules["daytona"] = types.ModuleType("daytona")
sys.modules["daytona.v0"] = fake_v0_mod
real_client, real_sleep = gpu.get_daytona_client, gpu.time.sleep
gpu.time.sleep = lambda s: None
secret_value = "hf_synthetic_secret_value_123"
os.environ["HF_TOKEN"] = secret_value

# Commands that write to a volume or the gateway stop at the placeholder catalog, before Daytona
def no_daytona():
    raise AssertionError("the placeholder catalog must stop the command before Daytona")

gpu.get_daytona_client = no_daytona
for command, argv in (
    (gpu.cmd_prefill, ["prefill", "media"]),
    (gpu.cmd_save_cache, ["save-cache", "engineering"]),
    (gpu.cmd_reconcile, ["reconcile"]),
):
    try:
        command(gpu.build_parser().parse_args(argv))
        raise AssertionError(f"{argv[0]} must refuse the placeholder catalog")
    except SystemExit as exc:
        assert "privacy/daytona-catalog.json" in str(exc), (argv, exc)

placeholder_load = gpu.load_catalog
configured_catalog = placeholder_load()
configured_catalog["policy"]["gatewayAdminUrl"] = "https://inference.example.test"
gpu.load_catalog = lambda: configured_catalog

with tempfile.TemporaryDirectory() as media_dir:
    pathlib.Path(media_dir, "models.json").write_text(_json.dumps(models_doc))
    os.environ["MEDIA_GPU_GEN_SERVER_DIR"] = media_dir

    def run_prefill(box):
        app = FakeApp(box)
        gpu.get_daytona_client = lambda: app
        out = io.StringIO()
        err = None
        with contextlib.redirect_stdout(out):
            try:
                gpu.cmd_prefill(gpu.build_parser().parse_args(["prefill", "media", "--ttl", "60"]))
            except BaseException as exc:
                err = exc
        return app, out.getvalue(), err

    ok_box = FakeBox("2 files 0.0 GB\nbad []\nPREFILL_DONE\n")
    app, out, err = run_prefill(ok_box)
    assert err is None and ok_box.deleted and app.closed, (err, out)
    p = app.v0.params
    assert p.ephemeral is True and p.ttl_minutes == 60 and p.labels["owner"] == "agenthub" and p.resources.cpu == 4
    assert not hasattr(p.resources, "gpu") and p.volumes[0].mount_path == "/mnt/media-weights" and p.volumes[0].volume_id == "vol-1"
    assert ok_box.uploads["/tmp/hf.token"].decode() == secret_value and "/tmp/models.json" in ok_box.uploads
    assert secret_value not in out and all(secret_value not in c for c in ok_box.cmds)
    assert any(c.startswith("chmod 600 /tmp/hf.token") for c in ok_box.cmds)

    bad_box = FakeBox("bad [('a/whole', 'r1', 'f')]\nPREFILL_DONE\n")
    app, out, err = run_prefill(bad_box)
    assert isinstance(err, SystemExit) and bad_box.deleted and app.closed, (err, out)

    dead_box = FakeBox("Traceback\nNOT_RUNNING\n")
    app, out, err = run_prefill(dead_box)
    assert isinstance(err, SystemExit) and dead_box.deleted

    boom_box = FakeBox("", exec_error=True)
    app, out, err = run_prefill(boom_box)
    assert isinstance(err, RuntimeError) and boom_box.deleted and app.closed
    assert secret_value not in out

    os.environ.pop("HF_TOKEN")
    real_secret = gpu.read_secret_value
    gpu.read_secret_value = lambda names, file_name=None: ""
    try:
        gpu.cmd_prefill(gpu.build_parser().parse_args(["prefill", "media"]))
        raise AssertionError("prefill without a token must refuse")
    except SystemExit as exc:
        assert "HF_TOKEN" in str(exc)
    finally:
        gpu.read_secret_value = real_secret
os.environ.pop("MEDIA_GPU_GEN_SERVER_DIR", None)
gpu.load_catalog = placeholder_load
gpu.get_daytona_client, gpu.time.sleep = real_client, real_sleep
for name, mod in saved_mods.items():
    if mod is None:
        sys.modules.pop(name, None)
    else:
        sys.modules[name] = mod
assert gpu.build_parser().parse_args(["prefill", "media"]).ttl == 90

# Caddy snippet: /v1/media needs the inference key even from the owner IP
snippet_text = (repo / "scripts/daytona-inference/gateway/Caddyfile.snippet").read_text(encoding="utf-8")
media_block = snippet_text.split("handle_path /v1/media/*", 1)[1].split("reverse_proxy", 1)[0]
assert "not header Authorization" in media_block and "remote_ip" not in media_block, media_block

# CORE-7: funding classes, no-PAYG fallback, shared quota, DATA-01, and ENV-01..03 precedence/redaction
sys.path.insert(0, str(repo / "scripts"))
import sync_inference_providers as sip

assert set(sip.FUNDING_CLASSES) == {
    "interactive subscription",
    "coding/token plan",
    "API grant",
    "prepaid wallet",
    "cash PAYG",
    "infra",
}
assert sip.resolve_funding_class({"provider": {}}) == "infra"
for ev in ("429", "503", "outage", "stale_ledger"):
    res = sip.evaluate_route_fallback(
        event=ev,
        funding_class="coding/token plan",
        entitlement_known=True,
        allow_payg_fallback=True,
        allow_extra_usage=True,
    )
    assert res["action"] == "block" and not res["fallbackAllowed"] and not res["extraUsageActivated"] and not res["paygFallback"], (ev, res)
unk = sip.evaluate_route_fallback(event="request", funding_class="coding/token plan", entitlement_known=False)
assert unk["action"] == "block" and unk["reason"] == "unknown_entitlement", unk
est = sip.evaluate_route_fallback(event="request", funding_class="interactive subscription", entitlement_known=True, quota_label_is_estimate=True)
assert est["action"] == "block" and est["reason"] == "estimate_not_entitlement", est
dep = sip.evaluate_route_fallback(event="request", funding_class="coding/token plan", entitlement_known=True, shared_quota_remaining=0)
assert dep["action"] == "block" and dep["reason"] == "shared_quota_exhausted", dep
d1 = sip.evaluate_route_fallback(
    event="request",
    funding_class="coding/token plan",
    data_class="ordinary_private",
    data_policy={"training": True, "retention": "zero", "allowedDataClasses": ["public"]},
)
assert d1["action"] == "block" and d1["reason"] == "training_enabled_for_ordinary_private" and not d1["settingsMutated"], d1
d2 = sip.evaluate_route_fallback(
    event="request",
    funding_class="API grant",
    data_class="regulated_phi",
    data_policy={"training": False, "retention": "zero", "allowedDataClasses": ["public", "ordinary_private"]},
)
assert d2["action"] == "block" and d2["reason"] == "unsupported_data_class", d2
env_res = sip.resolve_scoped_env(
    "OPENCODE_GO_API_KEY",
    profile_env={"OPENCODE_GO_API_KEY": "prof-secret-1"},
    process_env={"OPENCODE_GO_API_KEY": "proc-secret-2"},
    user_env={"OPENCODE_GO_API_KEY": "user-secret-3"},
    service_env={"OPENCODE_GO_API_KEY": "svc-secret-4"},
)
assert env_res["effectiveScope"] == "profile" and env_res["redacted"] is True and "prof-secret-1" not in str(env_res), env_res
ref_before = sip.evaluate_env_refresh("hash-a", "hash-b", process_restarted=False)
assert not ref_before["processRefreshed"] and ref_before["requiresExplicitRestart"], ref_before
ref_after = sip.evaluate_env_refresh("hash-a", "hash-b", process_restarted=True)
assert ref_after["processRefreshed"] and not ref_after["requiresExplicitRestart"], ref_after

# Cline takes provider.defaultModel when the catalog names it, else the first model; an unknown name is refused.
_dm_spec = {"provider": {"id": "fx"}, "models": [{"id": "app-alias"}, {"id": "agent-default"}]}
assert sip.default_model_id(_dm_spec) == "app-alias"
_dm_spec["provider"]["defaultModel"] = "agent-default"
assert sip.default_model_id(_dm_spec) == "agent-default"
_dm_spec["provider"]["defaultModel"] = "not-listed"
try:
    sip.default_model_id(_dm_spec)
    raise AssertionError("an unknown provider.defaultModel must be refused")
except RuntimeError:
    pass

print("PY_UNIT_PASS")
'@

$pyUnitFile = Join-Path ([IO.Path]::GetTempPath()) ("agenthub-inf-unit-" + [Guid]::NewGuid().ToString('N') + '.py')
try {
    [IO.File]::WriteAllText($pyUnitFile, $pyUnit)
    $pyOut = & python -I $pyUnitFile $repoRoot 2>&1 | Out-String
} finally {
    Remove-Item -LiteralPath $pyUnitFile -Force -ErrorAction SilentlyContinue
}
Assert-True ($LASTEXITCODE -eq 0 -and ($pyOut -match 'PY_UNIT_PASS')) "Python unit tests failed: $pyOut"

# 3. Synthetic UserProfile end-to-end test for Sync-InferenceProviders.ps1
$tmpRoot = Join-Path ([IO.Path]::GetTempPath()) ("agenthub-inf-test-" + [Guid]::NewGuid().ToString('N'))
$fakeHome = Join-Path $tmpRoot 'home'
$fakeRoaming = Join-Path $tmpRoot 'roaming'
$sentinelKey = 'synthetic-sentinel-key-never-print-9999'

try {
    $dirs = @(
        "$fakeHome/.config/opencode",
        "$fakeHome/.codex",
        "$fakeHome/.factory",
        "$fakeHome/.grok",
        "$fakeHome/.copilot",
        "$fakeRoaming/Code - Insiders/User",
        "$fakeHome/.config/kilo",
        "$fakeHome/.cline/data/settings",
        "$fakeHome/.zcode/v2"
    )
    foreach ($d in $dirs) { New-Item -ItemType Directory -Force -Path $d | Out-Null }

    [IO.File]::WriteAllText("$fakeHome/.config/opencode/opencode.json", (@{
        model = 'zai-glm-plan/glm-5.4'
        small_model = 'zai-glm-plan/glm-5.4-flash'
        providers = @{ 'zai-glm-plan' = @{ name = 'Z.ai GLM Coding Plan' } }
        agents = @{ title = @{ model = 'zai-glm-plan/glm-5.4-flash' } }
    } | ConvertTo-Json -Depth 10))

    [IO.File]::WriteAllText("$fakeHome/.codex/config.toml", "forced_login_method = `"chatgpt`"`nmodel = `"gpt-6.2-sol`"`n")
    [IO.File]::WriteAllText("$fakeHome/.factory/settings.json", (@{ model = $null; sessionDefaultSettings = @{ model = 'custom:old-gateway-default' }; customModels = @(@{ model = 'glm-5.4-zai'; baseUrl = 'https://example.invalid/v1' }, @{ model = 'old-gateway-default'; baseUrl = 'https://inference.example.test/v1' }, @{ model = 'old-gateway-unused'; baseUrl = 'https://inference.example.test/v1' }) } | ConvertTo-Json -Depth 10))
    [IO.File]::WriteAllText("$fakeHome/.grok/config.toml", "[models]`ndefault = `"grok-4`"`n`n[model.daytona-specialist]`nmodel = `"qwen3.8-27b-q8`"`nname = `"Old Daytona Specialist`"`n")
    [IO.File]::WriteAllText("$fakeRoaming/Code - Insiders/User/chatLanguageModels.json", (@(@{ name = 'Copilot'; vendor = 'copilot' }, @{ name = 'Daytona H200'; vendor = 'customendpoint'; models = @() }) | ConvertTo-Json -Depth 10))
    [IO.File]::WriteAllText("$fakeHome/.config/kilo/kilo.jsonc", (@{ model = 'mimo/mimo-v2.6-pro'; provider = @{ mimo = @{ name = 'MiMo' } } } | ConvertTo-Json -Depth 10))
    [IO.File]::WriteAllText("$fakeHome/.cline/data/settings/providers.json", (@{ version = 1; lastUsedProvider = 'cline'; providers = @{ cline = @{ settings = @{ auth = @{ accessToken = 'tok-keep' } } } } } | ConvertTo-Json -Depth 10))
    [IO.File]::WriteAllText("$fakeHome/.zcode/v2/provider_config.json", (@{ schemaVersion = 1; config = @{ providerOrder = @('account:zai-start-plan', 'daytona-legacy-example'); providerConfigRules = @{ providerRules = @(@{ providerId = 'account:zai-start-plan'; config = @{ modelOrder = @('GLM-5.4') } }, @{ providerId = 'daytona-legacy-example'; config = @{ modelOrder = @('old') } }) } } } | ConvertTo-Json -Depth 10))

    $prevKey = $env:AGENTHUB_INFERENCE_KEY
    $env:AGENTHUB_INFERENCE_KEY = $sentinelKey
    try {
        $before = @(Get-ChildItem -LiteralPath $tmpRoot -Recurse -File | Sort-Object FullName | ForEach-Object { "$($_.FullName) $((Get-FileHash -LiteralPath $_.FullName).Hash)" })
        $publicOut = (& pwsh -NoProfile -File $syncScript -Apply -UserProfile $fakeHome -RoamingConfig $fakeRoaming -Json | Out-String)
        Assert-True ($LASTEXITCODE -eq 0) "Sync -Apply on the placeholder registry failed: $publicOut"
        $publicRows = @($publicOut | ConvertFrom-Json)
        Assert-True ($publicRows.Count -gt 0 -and @($publicRows | Where-Object { $_.status -ne 'not-configured' }).Count -eq 0) "Placeholder registry must report not-configured: $publicOut"
        $after = @(Get-ChildItem -LiteralPath $tmpRoot -Recurse -File | Sort-Object FullName | ForEach-Object { "$($_.FullName) $((Get-FileHash -LiteralPath $_.FullName).Hash)" })
        Assert-True (($before -join "`n") -ceq ($after -join "`n")) 'Placeholder registry must not write any host config'

        foreach ($launcher in @('Invoke-ClaudeQwen4.ps1', 'Invoke-CodexQwen4.ps1')) {
            $launcherOut = (& pwsh -NoProfile -File (Join-Path $repoRoot 'scripts' $launcher) 2>&1 | Out-String)
            Assert-True ($LASTEXITCODE -ne 0 -and $launcherOut -match 'No gateway is configured') "$launcher must refuse the placeholder registry: $launcherOut"
        }

        # A synthetic overlay, kept outside the profile so it is not part of the host files.
        $overlayRoot = Join-Path $tmpRoot 'overlay'
        New-Item -ItemType Directory -Force -Path (Join-Path $overlayRoot 'privacy') | Out-Null
        $private = Get-Content -LiteralPath $specPath -Raw -Encoding UTF8 | ConvertFrom-Json
        $private.provider.baseUrl = 'https://inference.example.test/v1'
        $private.provider.mediaBaseUrl = 'https://inference.example.test/v1/media'
        $private.provider.anthropicBaseUrl = 'https://inference.example.test'
        $private.models[0].id = 'qwen4-35b-example'
        $private.models[0].displayName = 'Qwen4 35B Example'
        $private.legacyProviderIds = @('daytona-legacy-example')
        [IO.File]::WriteAllText((Join-Path $overlayRoot 'privacy' 'inference-providers.json'), ($private | Select-Object schemaVersion, provider, models, legacyProviderIds | ConvertTo-Json -Depth 20))
        $env:AGENTHUB_OVERLAY = $overlayRoot

        . (Join-Path $repoRoot 'scripts' 'lib' 'RegistryOverlay.ps1')
        $merged = Read-AgentHubRegistryDocument -RepositoryRoot $repoRoot -Name 'inference-providers.json'
        Assert-True ($merged.provider.baseUrl -eq 'https://inference.example.test/v1' -and $merged.models[0].id -eq 'qwen4-35b-example' -and $merged.hosts.opencode) 'PowerShell overlay merge must replace provider and models and keep hosts'

        $applyOut = (& pwsh -NoProfile -File $syncScript -Apply -UserProfile $fakeHome -RoamingConfig $fakeRoaming -Json | Out-String)
        Assert-True ($LASTEXITCODE -eq 0) "Sync -Apply failed: $applyOut"
        Assert-True ($applyOut -notmatch [regex]::Escape($sentinelKey)) 'Sync output leaked API key'

        $auditOut = (& pwsh -NoProfile -File $syncScript -Audit -UserProfile $fakeHome -RoamingConfig $fakeRoaming -Json | Out-String)
        Assert-True ($LASTEXITCODE -eq 0) "Sync -Audit failed: $auditOut"
        Assert-True ($auditOut -notmatch [regex]::Escape($sentinelKey)) 'Audit output leaked API key'

        $auditRows = $auditOut | ConvertFrom-Json
        foreach ($h in @('opencode', 'codex', 'factory', 'grok', 'copilot', 'vscode-insiders', 'kilo', 'cline', 'zcode')) {
            $row = $auditRows | Where-Object { $_.host -eq $h } | Select-Object -First 1
            Assert-True ($null -ne $row -and $row.status -eq 'current') "Expected host $h status=current after apply, got $($row.status)"
            Assert-True ($row.fundingClass -eq 'infra' -and $row.preserveNativeAuth -eq $true -and $row.autoPaygFallback -eq $false) "Host $h missing CORE-7 funding/auth metadata"
        }

        # CORE-7: -AuditEnv redacted scope inventory & launcher dry-run isolation (zero secret leakage, PAYG keys cleared)
        $envAuditOut = (& pwsh -NoProfile -File $syncScript -AuditEnv -Json | Out-String)
        Assert-True ($LASTEXITCODE -eq 0) "Sync -AuditEnv failed: $envAuditOut"
        Assert-True ($envAuditOut -notmatch [regex]::Escape($sentinelKey)) 'AuditEnv output leaked API key'
        $envAuditObj = $envAuditOut | ConvertFrom-Json
        Assert-True ($envAuditObj.fundingClass -eq 'infra' -and $envAuditObj.autoPaygFallback -eq $false) 'AuditEnv fundingClass/autoPaygFallback mismatch'

        $prevDryRun = $env:AGENTHUB_LAUNCHER_DRY_RUN
        $prevAnthKey = $env:ANTHROPIC_API_KEY
        $prevOaiKey = $env:OPENAI_API_KEY
        $prevLocalApp = $env:LOCALAPPDATA
        try {
            $env:AGENTHUB_LAUNCHER_DRY_RUN = '1'
            $env:ANTHROPIC_API_KEY = 'synthetic-anth-payg-do-not-use'
            $env:OPENAI_API_KEY = 'synthetic-oai-payg-do-not-use'
            $env:LOCALAPPDATA = Join-Path $tmpRoot 'localappdata'

            $claudeDry = (& pwsh -NoProfile -File (Join-Path $repoRoot 'scripts' 'Invoke-ClaudeQwen4.ps1') 2>&1 | Out-String)
            Assert-True ($LASTEXITCODE -eq 0) "Invoke-ClaudeQwen4 dry-run failed: $claudeDry"
            Assert-True ($claudeDry -notmatch [regex]::Escape($sentinelKey) -and $claudeDry -notmatch 'synthetic-anth-payg') 'Invoke-ClaudeQwen4 dry-run leaked secret'
            $claudeJson = $claudeDry | ConvertFrom-Json
            Assert-True ($claudeJson.fundingClass -eq 'infra' -and $claudeJson.anthropicApiKeyCleared -eq $true -and $claudeJson.autoPaygFallback -eq $false -and $claudeJson.keyScope -eq 'process') "Invoke-ClaudeQwen4 dry-run contract mismatch: $claudeDry"
            Assert-True ($env:ANTHROPIC_API_KEY -eq 'synthetic-anth-payg-do-not-use') 'Invoke-ClaudeQwen4 must restore parent ANTHROPIC_API_KEY'

            $codexDry = (& pwsh -NoProfile -File (Join-Path $repoRoot 'scripts' 'Invoke-CodexQwen4.ps1') 2>&1 | Out-String)
            Assert-True ($LASTEXITCODE -eq 0) "Invoke-CodexQwen4 dry-run failed: $codexDry"
            Assert-True ($codexDry -notmatch [regex]::Escape($sentinelKey) -and $codexDry -notmatch 'synthetic-oai-payg') 'Invoke-CodexQwen4 dry-run leaked secret'
            $codexJson = $codexDry | ConvertFrom-Json
            Assert-True ($codexJson.fundingClass -eq 'infra' -and $codexJson.openAiApiKeyCleared -eq $true -and $codexJson.autoPaygFallback -eq $false -and $codexJson.keyScope -eq 'process') "Invoke-CodexQwen4 dry-run contract mismatch: $codexDry"
            Assert-True ($env:OPENAI_API_KEY -eq 'synthetic-oai-payg-do-not-use') 'Invoke-CodexQwen4 must restore parent OPENAI_API_KEY'
            $codexQ4Cfg = Get-Content (Join-Path $env:LOCALAPPDATA 'AgentHub\codex-qwen4\config.toml') -Raw -Encoding UTF8
            Assert-True ($codexQ4Cfg -match 'requires_openai_auth = false' -and $codexQ4Cfg -notmatch 'fallback_provider') 'Codex Qwen4 profile must disable OpenAI auth and omit fallback_provider'

            # The launchers pick the qwen4-family model, not whatever the catalog lists first.
            $orderedRoot = Join-Path $tmpRoot 'overlay-ordered'
            New-Item -ItemType Directory -Force -Path (Join-Path $orderedRoot 'privacy') | Out-Null
            $ordered = Get-Content -LiteralPath (Join-Path $overlayRoot 'privacy' 'inference-providers.json') -Raw -Encoding UTF8 | ConvertFrom-Json
            $appAlias = $ordered.models[0] | ConvertTo-Json -Depth 20 | ConvertFrom-Json
            $appAlias.id = 'app-alias-example'
            $appAlias.family = 'example'
            $ordered.models = @($appAlias) + @($ordered.models)
            [IO.File]::WriteAllText((Join-Path $orderedRoot 'privacy' 'inference-providers.json'), ($ordered | ConvertTo-Json -Depth 20))
            $savedOverlay = $env:AGENTHUB_OVERLAY
            try {
                $env:AGENTHUB_OVERLAY = $orderedRoot
                foreach ($launcher in @('Invoke-ClaudeQwen4.ps1', 'Invoke-CodexQwen4.ps1')) {
                    $orderedOut = (& pwsh -NoProfile -File (Join-Path $repoRoot 'scripts' $launcher) 2>&1 | Out-String)
                    Assert-True ($LASTEXITCODE -eq 0 -and ($orderedOut | ConvertFrom-Json).model -eq 'qwen4-35b-example') "$launcher must pick the qwen4 model when another model is listed first: $orderedOut"
                }
            } finally {
                $env:AGENTHUB_OVERLAY = $savedOverlay
            }
        }
        finally {
            $env:AGENTHUB_LAUNCHER_DRY_RUN = $prevDryRun
            $env:ANTHROPIC_API_KEY = $prevAnthKey
            $env:OPENAI_API_KEY = $prevOaiKey
            $env:LOCALAPPDATA = $prevLocalApp
        }

        # Verify preserved defaults and the two model contexts
        $oc = Get-Content "$fakeHome/.config/opencode/opencode.json" -Raw -Encoding UTF8 | ConvertFrom-Json
        Assert-True ($oc.model -eq 'zai-glm-plan/glm-5.4') 'OpenCode default model changed'
        Assert-True ($oc.small_model -eq 'zai-glm-plan/glm-5.4-flash') 'OpenCode small_model changed'
        Assert-True ($oc.providers.'agenthub-daytona'.settings.headerTimeout -eq 1200000) 'OpenCode gateway header timeout must survive fleet sync'
        $im = $oc.providers.'agenthub-daytona'.models.'qwen4-35b-example'
        Assert-True ($null -ne $im -and $im.limit.context -eq 262144 -and $im.limit.output -eq 32768 -and $im.limit.input -eq 229376 -and (-not $im.disabled)) 'Qwen4 context/output/disabled mismatch'
        Assert-True ($im.compatibility.reasoningField -eq 'reasoning_content') 'OpenCode must read the reasoning field the gateway streams'
        Assert-True (@($oc.providers.'agenthub-daytona'.models.PSObject.Properties).Count -eq 1) 'OpenCode must expose exactly one gateway model'

        $codexCfg = Get-Content "$fakeHome/.codex/config.toml" -Raw -Encoding UTF8
        Assert-True ($codexCfg -notmatch '\[profiles\.daytona-') 'Codex config.toml must not contain inline [profiles.daytona-*]'
        foreach ($p in @('qwen4-35b-example')) {
            Assert-True (Test-Path -LiteralPath "$fakeHome/.codex/$p.config.toml") "Missing standalone Codex profile $p.config.toml"
        }

        $fa = Get-Content "$fakeHome/.factory/settings.json" -Raw -Encoding UTF8 | ConvertFrom-Json
        $faIds = @($fa.customModels | ForEach-Object model)
        Assert-True ($fa.sessionDefaultSettings.model -eq 'custom:old-gateway-default') 'Factory session default changed'
        Assert-True ($faIds -contains 'old-gateway-default') 'Factory gateway entry still named by the custom: default must be kept'
        Assert-True ($faIds -notcontains 'old-gateway-unused') 'Stale Factory gateway entry must be pruned'
        Assert-True ($faIds -contains 'glm-5.4-zai') 'Factory entry for another endpoint must be preserved'
        $faInk = @($fa.customModels | Where-Object { $_.model -eq 'qwen4-35b-example' })
        Assert-True ($faInk.Count -eq 1 -and $faInk[0].maxContextLimit -eq 262144) 'Factory Qwen4 entry must carry maxContextLimit'
        Assert-True ($faInk[0].noImageSupport -eq $false -and $faInk[0].reasoningEffort -eq 'high') 'Factory Qwen4 entry must enable image input and the registry default effort'

        $cl = Get-Content "$fakeHome/.cline/data/settings/providers.json" -Raw -Encoding UTF8 | ConvertFrom-Json
        Assert-True ($cl.lastUsedProvider -eq 'cline') 'Cline lastUsedProvider changed'
        Assert-True ($cl.providers.cline.settings.auth.accessToken -eq 'tok-keep') 'Cline OAuth token altered'
        Assert-True ($cl.providers.'openai-compatible'.settings.baseUrl -eq 'https://inference.example.test/v1') 'Cline openai-compatible baseUrl mismatch'

        $grokCfg = Get-Content "$fakeHome/.grok/config.toml" -Raw -Encoding UTF8
        Assert-True ($grokCfg -notmatch '\[model\.daytona-specialist\]') 'Legacy Grok [model.daytona-specialist] must be pruned'
        Assert-True ($grokCfg -match 'Qwen4 35B Example') 'Grok display names must include the model label the registry actually serves'

        $vscCfg = Get-Content "$fakeRoaming/Code - Insiders/User/chatLanguageModels.json" -Raw -Encoding UTF8 | ConvertFrom-Json
        Assert-True (@($vscCfg | Where-Object { $_.name -eq 'Daytona H200' }).Count -eq 0) 'Legacy VS Code Daytona H200 group must be pruned'
        Assert-True (@($vscCfg | Where-Object { $_.name -eq 'Copilot' }).Count -eq 1) 'Copilot group in VS Code must be preserved'

        $zcCfg = Get-Content "$fakeHome/.zcode/v2/provider_config.json" -Raw -Encoding UTF8 | ConvertFrom-Json
        Assert-True ($zcCfg.config.providerOrder -notcontains 'daytona-legacy-example') 'Legacy ZCode providerOrder entry must be pruned'
        Assert-True ($zcCfg.config.providerOrder -contains 'account:zai-start-plan') 'ZCode account:zai-start-plan must be preserved'
        $zcModel = $zcCfg.config.modelConfigRules.providerModelRules | Where-Object { $_.providerId -eq 'agenthub-daytona' }
        Assert-True ($zcModel.config.properties.inputFormat.supportsImage -and $zcModel.config.properties.supportsToolCall) 'ZCode Qwen4 rule must declare images and tools'
        Assert-True (($zcModel.config.optionSpecs.reasoningLevel.values -join ',') -eq 'none,low,high,xhigh') 'ZCode Qwen4 rule must offer the reasoning levels'
        Assert-True ($zcModel.config.optionSpecs.maxOutputTokens.max -eq 32768) 'ZCode Qwen4 output limit mismatch'
    }
    finally {
        $env:AGENTHUB_INFERENCE_KEY = $prevKey
    }
}
finally {
    $env:AGENTHUB_OVERLAY = $previousOverlay
    if (Test-Path -LiteralPath $tmpRoot) {
        Remove-Item -LiteralPath $tmpRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
}

Write-Host 'PASS: Test-InferenceProviders.ps1'
