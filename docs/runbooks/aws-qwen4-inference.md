# Qwen4 35B Uncensored AWS inference worker

CORE-240 successor to [aws-inkling-inference.md](aws-inkling-inference.md). The fleet's preferred
private model is `qwen4-35b-uncensored` (OpenUncensored/Qwen4-35B-A3B-Uncensored, BF16, 262144
context, MTP speculative decoding), served on a MahumTech Ohio `g7e.4xlarge` Spot worker behind the
same gateway. The Inkling worker is retired. Registry source of truth:
`registry/inference-providers.json` (provider `agenthub-daytona`).

## Entity, account and region

- Entity: MahumTech LLC, AWS member account ending `.2557`, profile `mahumtech-unattended`.
  Never launch this worker under ABACare; client resources stay in their own account.
- Region: `us-east-2` (Ohio). The organization SCP restricts launches to Ohio/Oregon.
- Credentials: gateway virtual key stays in `AGENTHUB_INFERENCE_KEY` (env or key file); never
  commit or echo values.

## Instance, quota and spend

- Instance: `g7e.4xlarge` Spot only, price cap `$2.35/h`. Observed `$2.2457/h` in `us-east-2c`
  on 2026-12-04. Spot capacity is not guaranteed; check offering and price before launch.
- vCPU quota: On-Demand/Spot G-instance quota `L-3819A6DF` must be >= 16 before launching.
- Cost admission: org daily budget `mahumtech-daily-gross-usage` ($50/day policy). The gateway
  proxy reserves 2 extra hours at $2.50/h when admitting a run.

## Guarded launcher (working-copy pattern)

Base launcher: `agenthub-private/scripts/shtrial_ohio_guarded_launch.py`. Keep a working copy per
change; apply the Qwen4 transforms below rather than editing the shared base in place.

- Image: `vllm/vllm-openai@sha256:63a160daa7b2c7eac713d2097c6d84d52d4ccf9a935788acdd610a563d39d286`
- Model revision: `0b86787a3396095bc19ab2746ac58040ee53cc01`
- Served model name: `qwen4-35b-uncensored`
- vLLM flags:

```
--trust-remote-code --dtype bfloat16 --max-model-len 262144
--gpu-memory-utilization 0.92 --max-num-seqs 4 --max-num-batched-tokens 8192
--enable-prefix-caching --enable-chunked-prefill
--kv-cache-dtype nvfp4 --attention-config.indexer_kv_dtype fp8
--tool-call-parser qwen4 --reasoning-parser qwen4 --enable-auto-tool-choice
--speculative-config '{"method":"mtp","num_speculative_tokens":3,"index_share_for_mtp_iteration":true}'
```

- Environment: `VLLM_USE_RUST_FRONTEND=1`
- Limits: max input 245760 tokens, max output 16384 tokens.

## Guard and leases

`guard.py` on the worker enforces a 60-minute idle stop, holds the `gpu-studio-lock` lease, and
reads the gateway key from `/gpu-studio/api-key`. No scheduled tasks or auto-start services; the
guard runs only while the worker is intended to be up.

## Transport (SSM port-forward only)

The worker has no public inbound path. Successor proxy/forward systemd units use exact-instance
IAM doc/policy (8000f series) and SSM port forwarding:

- Port `18961`: SSM forward to the worker's vLLM port.
- Port `18962`: proxy listener; LiteLLM `api_base http://172.18.0.1:18962/v1`.

## Public endpoint and clients

- Public URL unchanged: `https://inference.shtrial.com/v1` (Cloudflare DNS -> Oregon gateway
  `i-03ca9964a28f553f9`). Anthropic-compatible base `https://inference.shtrial.com`.
- `reasoning_effort`: `low` / `high` / `xhigh` (NOT `medium`); default `high`.
- Opt-in launchers: `scripts/Invoke-ClaudeQwen4.ps1` (Claude Code, `--effort high`,
  `CLAUDE_CODE_MAX_CONTEXT_TOKENS=245760`) and `scripts/Invoke-CodexQwen4.ps1` (isolated
  `%LOCALAPPDATA%\AgentHub\codex-qwen4` CODEX_HOME, provider `agenthub-qwen4`; migrates a known
  retired `codex-inkling` profile automatically). Fleet host configs roll out via
  `sync_inference_providers.py` after gateway acceptance.

## Recovery

Recovery is manual: no auto-restart after Spot eviction or idle stop. Re-run the guarded launcher,
verify the SSM forward/proxy units and the gateway alias, then re-check `/v1/models` and a small
completion through `https://inference.shtrial.com/v1` before returning the worker to service.
