# Stills: quote, generate, cache

`scripts/generate_stills.py <jobRoot>` turns every `still` scene in `story/picture-plan.json` into a real picture. It quotes by default and spends nothing; `--run` makes the calls.

```text
py -3 scripts/generate_stills.py <jobRoot>                       # quote only
py -3 scripts/generate_stills.py <jobRoot> --run                  # openai-image, the default
py -3 scripts/generate_stills.py <jobRoot> --run --lane runware-image --public-dir <kit>/public
```

- Lanes: `openai-image` is the default for every identity, then `runware-image` (about $0.006, the cheap draft lane, verified by a real call on 2026-11-06; the quote is the measured price times 1.5). `azure-image` is disabled: its gpt-image-2.5 deployments were deleted 2026-12-09 and Azure offers no gpt-image-2.6, so it returns only when Azure lists 2.6.
- `openai-image` (OpenAI direct `gpt-image-2.6-flare`, or `-sunburst` through `MEDIA_STUDIO_OPENAI_IMAGE_MODEL`) runs pay-as-you-go on `OPENAI_API_KEY`, authorized by the owner for every identity. It takes `quality` low to `max`, and `visual.complexity` low, medium or high (omitted means the API default, high). Prices are $5 text in, $8 image in and $30 image out per 1M tokens, recorded from the real usage; the quote is a planning estimate with a 1.5x margin. It makes PNG stills only: SVG, animated GIF and markup edits are API features this kit does not drive, and exact diagrams and screens stay in the kit.
- Each still needs `visual.prompt` (what the photograph shows). Text, logos and real people are always ruled out in the composed prompt; words go in the kit.
- A picture is never bought twice: the cache key is the prompt, size, quality and lane. A changed prompt pays again and the old file moves to `assets/stills/superseded/`.
- `--max-usd` (default 2.00) and `--max-images` (default 24) stop a run before any call when the quote is over.
- Output: `assets/stills/<sceneId>.png`, `assets/stills/manifest.json` and one `image` line per picture in `qa/spend-ledger.jsonl`. `visual.src` in the plan is rewritten to the file.
- A provider safety flag fails that scene only. A missing key fails clearly without a call.
- Layout: a still renders as a full-bleed photo scene (`layout`, `focus`) in the kit; judge the Remotion frame, never the raw PNG.
- A generated clip, not a picture, goes through `irukadark.md`.
