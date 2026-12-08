# Compose

## Workflow contract

1. Use the accepted assets and receipts, approved plan and valid timing evidence.
2. Build the candidate from the accepted sources, regenerate dependent cues after picture changes and run the delivery gates.
3. Hand `review` the encoded candidate, compose map and matching QA evidence.
4. If a cue, take or receipt is invalid, return that beat to its owning stage and preserve the last accepted candidate.

Assemble locked inputs. Do not rewrite the screenplay. Never scaffold or edit a Remotion app, composition, manifest, dependency or render helper in a product repository; work in the shared runtime kit or the job workspace.

Check the runtime first; repair a stale one from `MEDIA_STUDIO_PACKAGE_ROOT`; never guess.

```powershell
$kit = Join-Path $env:LOCALAPPDATA 'AgentHub/media-studio/briefing-kit'
$tools = Join-Path $env:LOCALAPPDATA 'AgentHub/media-studio/_shared/tools'
foreach ($m in "$kit/package.json", "$tools/plugin.json") { if ((Get-Content $m -Raw | ConvertFrom-Json).version -ne '4.9.1') { throw "Stale runtime: $m" } }
```

## Pick the tool

One renderer per job:

- Archetype kit, parametrised templates: Remotion via the official `remotion-dev/skills` (board 1600×1000, 30 fps). Render only after `validate-picture-inputs.mjs` passes.
- Viewer-facing explainer or training film: the `Explainer` composition in `kit/explainer/`. Props come from `build-explainer.mjs` (never hand-written), which refuses words that would be cut and arrows that would cross a box; `still-explainer.mjs` draws a sheet of frames before the film is rendered; the picture is measured by `measure-explainer-frames.mjs`, and `validate-explainer-release.mjs --require-metrics` must pass. `Briefing` is for decks and legacy jobs, not for a new film.
- Paused GSAP timeline HTML: HyperFrames, when the job names it.
- Captured product: the screen stage (`kit/screencast/render-stage.mjs`, one remote Remotion render per run; Recast for `mobileLayout` jobs), composed by `compose-screencast.mjs`.
- Concat, mux, format: FFmpeg, finished by `Finish-Media.ps1`.

## Placement

Capture stays local. Renders follow `render-lanes.md`; report lane and cost.

## Delivery

Use a new id and checksum for each render; never overwrite a reviewed candidate. After `review` passes:

- Review candidates stay in the job workspace (`<job>/review/<candidateId>`); only the accepted file reaches the library. Deliver to the owning collection's `libraryFolder` under the library root, optionally one named-collection folder below it. Files are `Short Title.mp4` (three or four words, no owner prefix) with companions sharing the stem and one `README.md` index. Write the job's `asset` block and run `node scripts/media-catalog.mjs`. Read `references/library.md` before naming a folder or file.
- Delete a superseded master and its reproducible intermediates. No `_old`, type or archive folders.
- Never put media in git or a product repository. Status names the rung: merged to dev, in main, deployed, production-verified.

## References

- `references/library.md`: Read before delivering. It holds the collection layout, file names, asset record and use-point checks.
- `references/runtime.md`: Read when the runtime check throws.
- `references/briefing.md`: Read when rendering with Remotion.
- `references/loudness.md`: Read when the target is not web or the bed needs tuning.
- `references/render-lanes.md`: Read before every render.
- `references/descript.md`: Read when a job wants Descript finishing.
- `../../studio/references/product-picture.md`: Read when any beat is `screen`.

Read when executing this skill for its detailed commands and gates. [Workflow detail](compose-detail.md)

For consulting profiles, load [consulting communication](../../studio/references/consulting-communication.md). Preserve readable on-screen results and approved audio direction across takes and derived cuts. Compare a restrained bed with silence when requested. Each export retains its own caption policy, framing and review.
