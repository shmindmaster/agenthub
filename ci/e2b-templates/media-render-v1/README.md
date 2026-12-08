# media-render-v1

E2B template for film renders: `agenthub-work-v1` plus fontconfig, DejaVu and Liberation fonts, Pillow, NumPy, imageio-ffmpeg, Playwright 1.65.1 and Chromium (8 vCPU, 8 GiB, 20 GiB free disk).

- `template.mjs` defines it with the `e2b` SDK Template API (2.67.1). `build.mjs` builds it; `E2B_API_KEY` is read from the environment only.
- The film kit and fonts are copied in by the media job with `--tar`, not baked in, so the template stays reproducible from this repo.
- Builds only on an explicit run. Nothing here builds on commit or in CI.
- `fromTemplate('agenthub-work-v1')` may need the team prefix (unverified).
- Use: `node scripts/e2b-run.mjs --owner <project> --template media-render-v1 ...` (see `packages/media-studio/skills/finish/references/render-lanes.md`). Treat the speed-up below as a single measurement, not a guarantee.

Measured 2026-12-01 (one 830 s film): single 8 vCPU box 215 s against 270 s on `agenthub-work-v1`; six-segment fan-out plus an audio box 91 to 111 s (about 3x). The film workspace build also bakes the film kit fonts (`copy` from its own folder); this repo definition leaves them to `--tar`. Use 4 ffmpeg workers per 8 GiB box: 8 workers were OOM-killed.
