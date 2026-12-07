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

## Guarded launcher

Launcher: `agenthub-private/scripts/shtrial_ohio_guarded_launch.py` (the Qwen4 version is on branch
`core-240-qwen4-launcher` until merged). The worker launched on 2026-12-07 runs `--max-num-seqs 4`;
the committed recipe uses 8, which applies only at the next launch.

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
- Limits: context 262144, max input 229376, max output 32768 tokens.

## Guard and leases

`guard.py` on the worker enforces a 60-minute idle stop, holds the `gpu-studio-lock` lease, and
reads the gateway key from `/gpu-studio/api-key`. No scheduled tasks or auto-start services; the
guard runs only while the worker is intended to be up.

## Transport (SSM port-forward only)

The worker has no public inbound path. An SSM port forward plus proxy unit on the gateway exposes it
to LiteLLM. Ports change with each replacement route (`api_base http://172.18.0.1:18978/v1` on
2026-12-07), so read the live value from the gateway's `/model/info` and follow
`agenthub-private/guidance/shtrial-quick-recovery.md`.

## Public endpoint and clients

- Public URL: `https://inference.shtrial.com/v1` (Cloudflare DNS -> Oregon gateway
  `i-03ca9964a28f553f9`). Anthropic-compatible base `https://inference.shtrial.com`.
- Model id `qwen4-35b-uncensored`, key in `AGENTHUB_INFERENCE_KEY`.
- Fleet host configs come from `registry/inference-providers.json` via
  `pwsh -NoProfile -File scripts/Sync-InferenceProviders.ps1 -Apply`.

## Request behaviour (measured on the public route, 2026-12-07)

| Setting | Behaviour |
|---|---|
| `reasoning_effort` | `none`, `low`, `high` (default), `xhigh`. Gateway aliases: `off`->`none`, `minimal`->`low`, `medium`->`high`, `max`->`xhigh` |
| Thinking off | `reasoning_effort: none`, `chat_template_kwargs.enable_thinking: false`, or Anthropic `thinking: {type: disabled}` |
| `thinking_token_budget` | Honoured through the gateway (16 asked, 16 used) |
| Reasoning in replies | `reasoning_content` on chat completions (stream and non-stream); `reasoning` item on Responses. The Anthropic route returns text blocks only |
| Reasoning in history | Replayed from either `reasoning_content` or `reasoning`; `preserve_thinking` is not needed |
| Mid-conversation system/developer messages | Honoured in place |
| Output | `max_tokens` 32768 accepted; JSON schema, streaming parallel tool calls, usage in stream, image input |
| Responses tools | Only `function` and `namespace` run. The gateway drops hosted `web_search` and freeform `custom` tools, which the server would reject with HTTP 400 |
| Sampling defaults | From the model's generation config: temperature 1.0, top_p 0.95, top_k 20 |

Keep one effort level for a whole session: the template writes the effort into the start of the
prompt, so changing it discards the prefix cache. Leave thinking on for coding; with `none` the same
reasoning question was answered wrongly. Video input and context above 262144 are not tested.

The gateway hook is `scripts/daytona-inference/gateway/reasoning_normalizer.py`, mounted read-only at
`/opt/agenthub/inference-gateway`. Replace the file and restart `agenthub-litellm` to load it. The
LiteLLM model entry carries max input 229376, max output 32768, capability flags and 1200 s
`timeout` / `stream_timeout`.

## Coding agents

One read-a-file tool call returned the right answer on 2026-12-07 from each of: OpenCode, ZCode
(bundled CLI), Codex, Claude Code, Kilo, Factory Droid, Grok, Copilot CLI and Cline. VS Code
Insiders and Amp configs audit as current but were not exercised. ZCode Desktop's UI was not
exercised.

| Agent | How to use |
|---|---|
| OpenCode, Kilo | model `agenthub-daytona/qwen4-35b-uncensored` |
| ZCode | provider "SHTrial Private Inference"; the headless CLI sent effort `xhigh` and max output 32768 |
| Claude Code | `scripts/Invoke-ClaudeQwen4.ps1` (opt-in; effort high, max input 229376, output 32768) |
| Codex | `scripts/Invoke-CodexQwen4.ps1 [exec options] "prompt"`; it already runs `codex exec`, so do not add `exec` |
| Factory Droid | `droid exec -m custom:Qwen4-35B-Uncensored-0` (the numeric suffix is the entry's position) |
| Grok | `-m agenthub-daytona-qwen4-35b-uncensored` |
| Copilot CLI | `--model agenthub-daytona/qwen4-35b-uncensored` |
| Cline | `-P openai-compatible -m qwen4-35b-uncensored` (`agenthub-daytona` is not a Cline provider id) |
| AutoClaw | Manual, see [autoclaw.md](autoclaw.md#private-qwen4-model) |

Claude Desktop, Cursor, Devin and Antigravity keep their native models.

## Recovery

Recovery is manual: no auto-restart after Spot eviction or idle stop. Re-run the guarded launcher,
verify the SSM forward/proxy units and the gateway alias, then re-check `/v1/models` and a small
completion through `https://inference.shtrial.com/v1` before returning the worker to service.
