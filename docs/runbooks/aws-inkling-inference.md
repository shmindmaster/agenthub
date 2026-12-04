# Inkling 2 Mini AWS inference worker

Superseded for the preferred private model by CORE-240: the fleet now serves qwen4-35b-uncensored (OpenUncensored/Qwen4-35B-A3B-Uncensored, BF16, 262144 ctx) on a MahumTech Ohio g7e.4xlarge Spot worker behind the same gateway; see [aws-qwen4-inference.md](aws-qwen4-inference.md). Inkling worker retired.

Status: The AWS Spot worker, `inkling-mini` gateway alias, and core API capabilities were verified on 2026-12-01. Live instance, lease, spend, and rollback state remain in private operations tracking. The endpoint and existing models continue to use the gateway described in [daytona-inference-gateway.md](daytona-inference-gateway.md).

## Existing hosting

The existing architecture keeps a persistent Caddy, LiteLLM and PostgreSQL gateway on `sh-inference` and connects disposable GPU workers behind it. `inference.shtrial.com` and `studio.shtrial.com` resolved to `192.0.2.1` on 2026-11-30. Coding clients use `https://inference.shtrial.com/v1` and `AGENTHUB_INFERENCE_KEY`. Preserve the DNS name, Cloudflare-authoritative zone, gateway, key controls, media paths, model aliases and existing Qwen backend while adding the AWS worker. The earlier migration and recovery procedure is [MIGRATION-2026-12-01.md](../../scripts/daytona-inference/gateway/MIGRATION-2026-12-01.md).

The Daytona engineering worker previously served Qwen on a spot MI355X. Its separate Inkling GGUF alias was deferred. The AWS worker below is a new official-checkpoint backend under `inkling-mini`; its deployment does not require rewriting DNS or relabeling the older alias.

## Additional opt-in host routes

These routes select `inkling-mini` only when explicitly invoked. They preserve each host's normal model and credential defaults. The owner workstation received the one-shot inference checks recorded below on 2026-12-01.

| Host | Explicit route | Verification |
| --- | --- | --- |
| Claude Code | `pwsh -File <AgentHub>/scripts/Invoke-ClaudeInkling.ps1` sets the gateway and credential in that process and invokes Claude with `--model inkling-mini --effort medium`. The launcher uses the process-only `ANTHROPIC_AUTH_TOKEN` bearer credential for the gateway. | Text request passed through Anthropic Messages on 2026-12-01. |
| Codex CLI | `pwsh -File <AgentHub>/scripts/Invoke-CodexInkling.ps1 <prompt>` uses an isolated `%LOCALAPPDATA%\AgentHub\codex-inkling` `CODEX_HOME` with the gateway's Responses API and existing `AGENTHUB_INFERENCE_KEY` environment reference. It does not alter the user's normal Codex settings, plugins, or default model. | Text request passed on 2026-12-01. |
| OpenCode CLI | Select the existing per-user `agenthub-daytona/inkling-mini` entry for a run, for example `opencode run --model agenthub-daytona/inkling-mini "<prompt>"`. | Text request passed on 2026-12-01. |
| Factory Droid | Select the opt-in `custom:inkling-mini` model with `droid exec --model custom:inkling-mini`. The canonical custom-model entry references `AGENTHUB_INFERENCE_KEY`. | Text request passed on 2026-12-01. |
| Kilo Code | Select `agenthub-daytona/inkling-mini` with `kilo run --model agenthub-daytona/inkling-mini`. | Text request passed on 2026-12-01. |
| Cline CLI | Select the installed OpenAI-compatible gateway provider with `cline -P openai-compatible -m inkling-mini`. | Text request passed on 2026-12-01. |
| Grok CLI | The local `agenthub-inkling-mini` entry uses chat completions and references `AGENTHUB_INFERENCE_KEY` by name. Select it with `grok -m agenthub-inkling-mini`. | Text request passed on 2026-12-01. |
| GitHub Copilot CLI | The separate `agenthub-inkling-planned` provider uses `apiKeyCommand` to read the Windows user environment at request time. Select `agenthub-inkling-planned/inkling-mini`. | Text request passed on 2026-12-01. |
| VS Code Insiders | The separate `AgentHub Inkling Mini (planned)` custom-endpoint group uses the existing secret-input reference. Select it in the model picker. | Not checked; requires selecting the model in the GUI. |
| Amp | The inactive `AgentHub Inkling Mini planned` custom URL router maps `openai/inkling-mini` to `inkling-mini`. Activate explicitly when needed and deactivate after use. | Not checked; a different custom URL provider is active. |

Gemini CLI and Kiro do not document a native OpenAI-compatible custom-provider route. Cursor's provider-wide base URL override affects its existing model routing, so an isolated opt-in entry is not configured. These host configurations were structurally checked on 2026-11-30; no model request or tool-calling verification has run for them.

## Target and published evidence

Use MahumTech LLC AWS the MahumTech AWS account, primary region `us-west-2`, and an EC2 `g7e.2xlarge` Spot worker. AWS describes one RTX PRO 6000 GPU with 96 GiB VRAM, 8 vCPUs, 64 GiB RAM and 1.9 TB instance store. Instance store is a disposable model cache. Store configuration and any necessary durable artifacts outside it. Confirm the account identity, Spot vCPU quota, regional offering, available capacity, current Spot price and credit applicability before launching. AWS's offering list is not a capacity guarantee. The latest Oregon prices observed on 2026-11-30 ranged by Availability Zone from $0.5222 to $2.1011 per hour, so do not use the attachment's single price as a budget guarantee.

Use the official `thinkingmachines/Inkling-2-Mini` checkpoint pinned to revision `7a67ae2314b44ef05c87fd1d4d311c58aaeb18f6`, and vLLM image `vllm/vllm-openai@sha256:eaa63fd6ee3aac77f3158e80ed79ec425db3a53f7cd666bf1954e96abfaf19a7`. The published RTX PRO 6000 experiment used vLLM with DSpark seven-token probabilistic drafts, a 262144-token maximum context and 0.85 GPU-memory utilization. Those published results are external evidence, not an AWS account validation. The current vLLM recipe calls for a newer nightly, so retain the tested digest until a replacement is validated on the target GPU.

Sources: [AWS G7e](https://aws.amazon.com/ec2/instance-types/g7e/), [official model card](https://huggingface.co/thinkingmachines/Inkling-2-Mini), [RTX PRO 6000 experiment](https://huggingface.co/blog/inkling-2-mini-inference-hillclimb), [vLLM recipe](https://recipes.vllm.ai/thinkingmachines/Inkling-2-Mini).

## Worker bring-up

1. Launch an Ubuntu 24.04 Spot instance through a launch template with IMDSv2, the NVIDIA driver and container runtime, a scoped instance role, and an encrypted root volume. Allow the gateway to reach the worker only over an authenticated private connection or encrypted tunnel. Do not expose port 8000 to the public internet. Spot eviction must remove the worker from service and trigger a new worker only while the service is intended to run.
2. Mount the disposable NVMe cache at `/mnt/models`, install Docker and the NVIDIA Container Toolkit, and verify `nvidia-smi` and `docker run --rm --gpus all` with an appropriate CUDA image. Download weights into that cache, or restore them from authorized durable storage. A stopped or replaced Spot instance can require a fresh download.
3. Start the pinned server. The loopback binding assumes the encrypted tunnel terminates on this host. Adjust the binding only for an authenticated private connection.

```bash
docker run -d --name inkling-inference --restart unless-stopped \
  --gpus all --ipc=host -p 127.0.0.1:8000:8000 \
  -v /mnt/models:/root/.cache/huggingface \
  vllm/vllm-openai@sha256:eaa63fd6ee3aac77f3158e80ed79ec425db3a53f7cd666bf1954e96abfaf19a7 \
  --model thinkingmachines/Inkling-2-Mini \
  --revision 7a67ae2314b44ef05c87fd1d4d311c58aaeb18f6 \
  --served-model-name inkling-mini --host 0.0.0.0 --port 8000 \
  --tool-call-parser inkling --enable-auto-tool-choice --reasoning-parser inkling \
  --max-model-len 262144 --gpu-memory-utilization 0.85 \
  --speculative-config '{"method":"dspark","num_speculative_tokens":7,"draft_sample_method":"probabilistic"}'
```

4. Verify worker health and `/v1/models`, then verify a text completion, streamed completion, structured tool call, image input and representative context sizes. Record the image digest, checkpoint revision, GPU, driver, results and actual cost. The published numerical benchmark is not an acceptance result for this instance.
5. Establish the encrypted worker-to-gateway route, register `inkling-mini` in LiteLLM pointing at the verified worker and grant the existing coding-agent virtual key access to that alias. Preserve other aliases and the media tool. Keep credentials in the existing secret store. Confirm authenticated `/v1/models`, chat completions and the `/v1/responses` behavior required by Codex. If the gateway cannot provide a protocol or model feature, keep the corresponding client disabled until it can.
6. Use the prepared opt-in client entries after gateway tests pass. Confirm the normal coding-agent entry points, including tool calling and vision where supported. Verify failed or interrupted workers are removed from routing and that recovery restores the new route. DNS remains on the gateway throughout.

## Recovery

A Spot interruption discards the worker and its instance store. Remove its backend from LiteLLM, then start a replacement from the launch template and recreate the authenticated route. If allocation or validation fails, retain existing gateway aliases and use an independently available configured provider. Keep any retained Daytona volumes and old gateway data until their own migration and backup have been verified.
