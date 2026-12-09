# media-studio

The **only public** video/audio/animation plugin. Infer form from the ask
(product demo, briefing, explainer, talking-head, and the rest) and run that
workflow. Live-product screencasts are this pack (Playwright capture finished by the screen stage, Recast on its legacy lane), not a second plugin.

**Rapid default:** a sentence or a source path is enough. Infer kind and delivery. Still run curation, gap-closure, writer, storyboard, visuals, director, Azure-first generate, Remotion/FFmpeg/Recast, craft critic, QA. Rapid means infer-and-run, not skip craft. Ask the user only when blocked.

Live-product screencasts use Playwright capture and the screen stage in this pack (`skills/studio/references/screen-stage.md`; Recast stays for mobile-layout and old jobs) (`kit/screencast/record-job.mjs`, `scripts/validate-product-picture.mjs`).

**Viewer-facing** jobs apply `skills/studio/references/story.md`. The screenplay carries story role, WIIFM, and tension; the storyboard carries shot plan, archetype, sound and one eye path per screen beat. Score < 85 from the story-experience review (`review`) does not ship. `intent: draft` skips generated plates and the critic gate. Product-screencast craft uses the product-picture contract. For verified product demos, `scripts/validate-demo-scenario.mjs` requires a source-hashed scenario with persona, problem, visible product outcome and CTA; `record-job.mjs` runs `scripts/validate-capture-preflight.mjs` (scene ids, cue keywords, typing budgets) before the first take. After recording, `scripts/validate-pointer-path.mjs` fails any take whose cursor reversed, wandered, over-travelled or scrolled past and returned. Every ratio is captured at its own viewport with device emulation (`job.captureViewports`, `record-job.mjs --ratio`), never cropped out of a desktop take; `scripts/validate-picture-integrity.mjs` fails stretched, upscaled, cropped, barred or undeclared-zoom product footage and a vertical cut recorded at a desktop viewport. After every recut, `scripts/validate-viewer-release.mjs` requires exact-candidate captions, loudness, authored-script pronunciation, visual/title/action-result reviews, frame integrity (`scripts/validate-frame-integrity.mjs`), picture integrity, the pointer-path report, the marketing floor on marketing cuts (`scripts/validate-marketing-readiness.mjs`, `skills/finish/references/marketing-readiness.md`) and a stitchable sequence before release. `scripts/build-contact-sheet.mjs` tiles the cue-sheet stills for the human watch-through.

**Explainer engine (4.0):** `kit/explainer/` is the composition engine for viewer-facing explainers and training films. It exists because the old board rendered one document layout for every scene: 22 archetypes were declared and the renderer read one, so `diagram-build` still produced the generic slide. The engine gives every declared archetype a composition family (statement, number, contrast, mechanism, layers, timeline, evidence, quote, checklist, media, sting, chapter, end), and every shot one hero, one light, one verb action and a landing hold. `kit/explainer/grammar.mjs` is the contract, `skills/studio/references/explainer-grammar.md` is the doctrine, and `kit/explainer/build-explainer.mjs` writes the props the `Explainer` composition renders. It also lays out every shot before the render (`fit.mjs`, `diagram.mjs`): pictures fill their region, and a film whose words would be cut or whose parts would overlap gets no props. `still-explainer.mjs` draws a contact sheet of single frames. Diagram icons are a vendored Lucide subset (`icons.json`, licence in `icons-LICENSE.txt`, rebuilt by `make-icons.mjs`). `measure-explainer-frames.mjs` measures the sampled picture (hero height, empty stretches, debris, static runs, landing hold) and `validate-explainer-release.mjs --require-metrics` refuses a film whose picture does not hold up. The `Briefing` composition stays for decks and legacy jobs; an explainer film routes to `Explainer`. Captions remain a sidecar `.srt`; nothing is burned into the picture. The method is adapted from a published reference; its implementation is PolyForm Noncommercial, so this is an independent implementation with its own tokens, code and fixture.
**Technical stories** (`programForm: technical-story`) are product or engineering changes told as 5–8 minute mini documentaries: `skills/studio/references/story.md` holds the beat map and markup rules; `kit/screencast/` holds the compositor, annotation overlay, code-reveal and card renderers with their manifest hints. Product-specific capture notes live under `skills/produce/references/`.

**Product picture** (`skills/studio/references/product-picture.md`): when the subject is a running product, the encoded film is the screen stage (full-bleed real frames, springing camera, real-pointer cursor, motion blur only while moving, visible result), not Ken Burns stills mixed with Remotion cards. `scripts/validate-product-picture.mjs` fails closed. Host projections must match `plugin.json`.

New recorded narration starts with [live rate and funding preflight](skills/produce/references/narration-preflight.md). Deepgram Flux is the default voice; the AssemblyAI clones are for Example Health films, or a job where the owner asks for them.

Version authority: root `plugin.json` (`4.0.2`). Host projections must match.
Runtime media stays outside AgentHub (`%LOCALAPPDATA%\AgentHub\media-studio` and `MEDIA_STUDIO_ROOT`, default `D:\Media-Studio`). Private show bibles and customer recordings stay outside this repository.

Canonical Remotion kit: `kit/` (scene-archetype library, plus `kit/screencast/` compositor tooling). Runtime copy: `%LOCALAPPDATA%\AgentHub\media-studio\briefing-kit`. Sync with `scripts/Sync-MediaStudioKit.ps1`.

**Creative forms, not a single product template:** Read
`skills/studio/references/creative-formats.md`. Media Studio supports
verified current-product demos, hybrid films, story-driven day-in-the-life
stories, entirely AI-generated human scenes, patients/children/families,
documentary, education, abstract visuals and envisioned future interfaces.
The marketing ad `creativeMode` selects these contexts; only the
`verified-demo` form requires the strict source-proven UI flow and
prescribed story beats. Other modes can build their own narrative or
nonlinear structure, with no AI-generated-human age ban, default blur,
mandatory text suppression, or arbitrary product-screen percentage.
Marketing-specific lint is not a replacement for the general film
crew's creative development and encoded review.

**Flexible storytelling schemas and preflight:** In addition to the
existing verified-product storyboard, `schemas/creative-storyboard.schema.json`
accepts free-form scene roles, generated images/video/3D, scripted
people, children/patients, full speculative UI, intentional silence,
non-linear order and form-specific transitions. `job.creativeMode`
is available to the wider studio workflow. The general screenplay
review requires independently evidenced judgments of audience,
form-fit, visual-story and representation without forcing a
current-product UI or a hero after scene three. The encoded viewer
review remains mandatory before delivery.

**Media-provider cost/quality selection:** For each missing story asset,
read `skills/produce/references/provider-cost-quality-routing.md`. Reuse actual
product capture, designed diagrams and accepted assets before proposing new
generation. `scripts/route_media.py --catalog` lists available/frozen local
lanes; `scripts/quote-runware-models.mjs` compares **live Runware model
prices** from public official schemas, without spending. AssemblyAI is
an audio/transcript analysis route, Runware offers supplemental multimodal
generation, and ElevenLabs is a conditional high-quality speech/music/SFX
candidate. Listing a model does **not** enable a frozen lane or authorize spend.
Quality/capability, rights and the exact-candidate film review outrank a cheaper quote. Generated UI is welcome in fiction/concepts/vision; current-product demonstrations use actual captured screens.

**Marketing ads** (5-120 s social and web ads in 16:9, 4:5 and 9:16): `kit/marketing/` is the generator (`mvg.mjs`). A spec of beats, a voice, an optional music bed and a CTA goes through lint, voice, timing, assets, capture reuse, the `MarketingAd` Remotion composition, QA (including OpenAI vision review of sampled frames) and delivery; spend is capped per run and cumulatively. See `kit/marketing/README.md`.

## Product-repository boundary

Product repositories are read-only inputs. Media Studio never adds or changes
video code, Playwright specs, Remotion apps, dependencies, configuration, seed
fixtures, assets, evidence, media, or Git state there. The job config and all
production source live in the external job workspace. Product defects become
readiness feedback and require a separate engineering task.

## Why this exists

Product Demo Studio is a specialized, fail-closed **product screencast** pipeline (Playwright capture, Recast pointer/click, four-domain review). Agents were routing briefings, training films, explainers, talking-heads, and motion-slide pieces through it because it was the only video pack.

This package is the parent studio. Product Demo Studio remains the product-screencast workflow inside it.

## Crew (skills, not a second control plane)

| Skill | Owns | Key references |
| --- | --- | --- |
| `studio` | Single entry point. Asks up to five quick questions (purpose, kind, length and destination, voice, picture), picks the approach, then runs write, produce and finish with state and approvals (`studio_init.py`, `production_status.py`) | `conductor.md`, `video.md`, `forms.md`, `creative-formats.md`, `story.md`, `scenes.md` |
| `script` | Brief, story and locked script, storyboard with a picture for every line; gates before spend | `brief.md`, `develop.md`, `plan.md` |
| `produce` | Screen takes through the host's browser route (`scripts/capture-browse.mjs`, wrapping agent-browser `--cursor`, or BrowserSkill through the Browser Workflows launcher), governed voice, stills, diagrams, Lottie and music under spend controls | `capture.md`, `generate.md`, `visuals.md`, `voice-recipes.md` |
| `finish` | Compose and render with the official Remotion plugin on Daytona, loudness, delivery, then a fresh reviewer's score and ship decision | `compose.md`, `render-lanes.md`, `review.md`, `gates.md` |

`studio` is the only front door; `script`, `produce` and `finish` also run alone for one stage of an existing job. `scripts/route_media.py` picks the funded lane for a need from `policy/provider-routing.json` (credits recorded in Linear, frozen lanes stay frozen). `scripts/check_visual_variety.py` fails a film that is words in boxes. The series and explanation schemas live in `schemas/series/` and `schemas/explanation.schema.json`.
Viewer-facing `briefing`, `training`, `explainer`, and `series-episode` require Remotion unless the user asked for a draft/basic cut. Do not vendor Remotion rules — resolve `video.programmatic-composition` to official `remotion-dev/skills`.

## Non-goals

- Do not convert Product Demo Studio into a general filmmaking engine.
- Do not centralize credentials, customer data, or private evidence here.
- Do not start local models, TTS/STT servers or embedders: Local AI is off. Hosted providers only, through the governed adapters. Never use Windows Narrator, SAPI, System.Speech or any other desktop voice.

Governed Deepgram Flux batch TTS uses `scripts/deepgram_cli.py`. Select `--voice flux-haley-en` for prepared support prompts. Existing calls default to Sienna. The CLI quotes by default. Execution requires intact shared accounting or a reviewed owner-authorized bounded epoch. See `skills/produce/references/content-controls.md`.

Runware training stills: `kit/cloud/cloud-ai.mjs illustration` provides an explicitly selected,
generated-stills-only, single-model job with resumable polling, a $1 per-job spend bound, private
hash-bound output, a content-hashed output inventory (`jobs/runware/<id>/inventory.json`) and
human review.
See `kit/cloud/README.md` for the job and retention contract. It does not publish an asset,
authorize customer data or establish provider entitlement. Offline tests:
`node --test tests/runware-image.test.mjs`.

## Self-hosted Daytona AI Media Lab

`scripts/daytona_media_client.py` calls the Slot 2 Daytona AI Media Lab across `image`, `image_edit`, `video`, `talk`, `tts`, `speakers`, `transcribe`, and `music`. It connects to your permanent media gateway endpoint (`--gateway-url`, `AGENTHUB_MEDIA_URL`, or `provider.mediaBaseUrl` in the private overlay's `privacy/inference-providers.json`; Bearer `AGENTHUB_INFERENCE_KEY`) with automatic direct Daytona preview URL fallback via `target.json` + `DAYTONA_API_KEY`, sends `authorization_profile` (`commercial` by default; `research` opt-in; the media gateway enforces it, answering 403 for a research model under the commercial profile), verifies output SHA-256 and byte sizes before deleting remote job artifacts, retries connection-level failures three times, and supports scene-manifest skip-on-complete (`run-manifest`). Existing Example Health/AssemblyAI/Deepgram narration rules above are unchanged.

### AI Media Lab screen

`scripts/media_lab_ui.py` (with `media_lab_ui.html`, standard library only) is a local screen for the same lab: one tab each for image, edit, video, talk, voice, transcribe and music, a commercial/research switch (commercial by default; a mode with no model in the profile is disabled), a job list with previews, download and open-folder, one-click reuse of an output as the next input, and a box strip with Start, Extend 60 min and Stop. Outputs and a small JSON (prompt, params, model, SHA-256) go to `D:\Media-Studio\gpu-gen\out\<date>\<job>`. It reuses `daytona_media_client.py` for every gateway call and runs the installed `gpu.py` (`up media --gpu MI355X`, `caddy-media`, `extend media`, `down media`) windowless, for the media role only; it refuses Start at 2/2 GPUs. It binds 127.0.0.1:8791, needs a per-run token plus Host and Origin checks, keeps the inference key server-side and masked, and exits after 30 minutes with no request and no running job. The hourly price shown is the MI355X spot rate read 2026-11-25 ($3.56/h); the installed `catalog.json` can override it with `policy.approxHourlyUsd`.

```powershell
python scripts\media_lab_ui.py --open        # serve and open the browser
python scripts\media_lab_ui.py --install-shortcut   # Start Menu "AI Media Lab" (pythonw, no console); --remove-shortcut undoes it
python -B -m unittest test_media_lab_ui   # offline, from scripts\
```

Media modes are not chat-model picker entries: agents use `daytona_media_client.py` or this screen.

## YouTube channel publishing (`scripts/youtube_publish.py`)

A command-line tool over the YouTube Data API v3 that replaces YouTube Studio browser automation. It is not tied to any channel: a profile (`--profile`, default `example-health`) names the credential directory `%LOCALAPPDATA%\AgentHub\youtube\<profile>\`, which holds `client_secret.json` and `token.json`. Two scopes are requested together in one sign-in: `https://www.googleapis.com/auth/youtube.force-ssl` (upload, update, delete, captions, playlists, channel setup, comments) and `https://www.googleapis.com/auth/yt-analytics.readonly` (`stats`). A token saved before the analytics scope existed still works for everything else, and `stats` then says to re-run `auth`. Also enable the YouTube Analytics API in the Cloud project; secrets and tokens are never printed or logged (all output is redacted) and `token.json` is written user-only.

**One-time setup (the channel owner):**

1. In the Google Cloud project, enable the YouTube Data API v3 and create an OAuth client of type **Desktop app**.
2. Save its JSON as `%LOCALAPPDATA%\AgentHub\youtube\<profile>\client_secret.json`.
3. Set the OAuth consent screen to **In production** (unverified is fine for your own use). In **Testing** the refresh token expires after 7 days.
4. Run `auth` once; it opens a browser, then saves `token.json`.

```powershell
pip install -r scripts\requirements-youtube.txt
python scripts\youtube_publish.py auth --profile example-health
python scripts\youtube_publish.py whoami --profile example-health
python scripts\youtube_publish.py inventory --out inventory.json
python scripts\youtube_publish.py publish manifest.json --ledger ledger.json --dry-run
python scripts\youtube_publish.py publish manifest.json --ledger ledger.json
python scripts\youtube_publish.py playlist-order PLAYLIST_ID 05 06 17      # ids or ledger keys (with --ledger)
python scripts\youtube_publish.py update-meta VIDEO_ID --title "New" --privacy unlisted
python scripts\youtube_publish.py delete VIDEO_ID --yes
python scripts\youtube_publish.py verify --ledger ledger.json --playlist PLAYLIST_ID=order.json
python -B -m unittest test_youtube_publish test_youtube_manage   # offline, from scripts\
```

Every command accepts `--profile`, `--profile-dir` and `--json`. Exit codes: 0 ok, 1 failure or verify mismatch, 2 bad input, 3 stopped on `quotaExceeded`.

**Manifest** (`publish`): a list of items with `n`, `file`, optional `srt`, `title`, `description`, `privacy` (`public`/`unlisted`/`private`), `made_for_kids` (default false), `category` (numeric id, e.g. 27 Education; default left to YouTube), `playlist`, `position`, `replaces` (old video id) and `old_action` (`delete`/`unlist`/`keep`, default `keep`). Per item: upload, captions (`en`, "English"), playlist insert (by `position`, else by `n` among the playlist items the ledger knows), then for `replaces` remove the old video from the playlist and apply `old_action`. The ledger (`n`, `title`, `link`, `captions`, `visibility`, `old_link`, `old_visibility`, plus `sha256`, `playlist_item_id`) is written after each step through a read-modify-write that leaves unknown keys untouched, so a re-run resumes and never uploads a film twice (matched by file SHA-256; a legacy entry with a link and no hash counts as uploaded). A changed file is refused rather than re-uploaded. `--dry-run` makes no API calls. Before running, the tool prints the estimated quota per bucket and refuses to start if it exceeds the locally tracked remaining daily estimate unless `--force`; on `quotaExceeded` it stops, keeps the ledger and lists what is left.

| Call | Quota |
| --- | --- |
| `videos.insert` | its own bucket: 100 calls a day, 1 unit each |
| any `list` | 1 unit (shared 10,000 a day) |
| `videos.update`, `videos.delete` | 50 |
| `playlistItems.insert` / `update` / `delete`, `playlists.insert` | 50 |
| `thumbnails.set` | 50 |
| `captions.insert` | 400 |

Quotas reset at midnight Pacific. The local meter lives in `quota.json` beside the token and is an estimate; the API remains the authority. Since 2026-11-02 uploads from unaudited projects are no longer forced private, so `public` and `unlisted` work.


**Analytics (`stats`).** Uses the YouTube Analytics API v2 (`reports.query`, `ids=channel==MINE`). It has its own quota and does not draw on the Data API's 10,000 units. Analytics data lags by about 1-2 days, so the last two days read low.

```powershell
python scripts\youtube_publish.py stats --ledger ledger.json                     # per video, last 28 days: views, minutes, avg duration, avg %, subscribers gained
python scripts\youtube_publish.py stats --start 2026-11-01 --end 2026-11-28 --by day
python scripts\youtube_publish.py stats --by traffic --playlist PLAYLIST_ID
python scripts\youtube_publish.py stats --video VIDEO_ID --retention --json      # audienceWatchRatio by elapsedVideoTimeRatio
```

**Routine channel management (no Studio needed).** All of it uses the `youtube.force-ssl` scope. Every write command prints its estimated quota before writing, accepts `--dry-run` (no write calls) and refuses to run past the remaining daily estimate unless `--force`; deletes need `--yes`. Put `--profile`, `--profile-dir` and `--json` after the command name (for example `captions list VIDEO --json`).

```powershell
python scripts\youtube_publish.py captions list VIDEO_ID
python scripts\youtube_publish.py captions replace VIDEO_ID fixed.srt --lang en --name English   # updates the track in place; no re-upload
python scripts\youtube_publish.py captions delete CAPTION_ID --yes
python scripts\youtube_publish.py playlists create --title "Introductions" --description "..." --privacy public
python scripts\youtube_publish.py playlists update PLAYLIST_ID --title "New title"                # idempotent
python scripts\youtube_publish.py playlists delete PLAYLIST_ID --yes
python scripts\youtube_publish.py playlists cover PLAYLIST_ID cover.png
python scripts\youtube_publish.py thumbnail VIDEO_ID thumb.png                                    # png/jpg/gif, up to 2 MB; also a `thumbnail` field per publish manifest item
python scripts\youtube_publish.py update-meta --from meta.json --dry-run                          # bulk: [{id, title?, description?, privacy?, made_for_kids?}], skips videos already correct
python scripts\youtube_publish.py channel show
python scripts\youtube_publish.py channel sync channel.json --dry-run                             # prints the diff first, then writes
python scripts\youtube_publish.py comments list --video VIDEO_ID --since 2026-11-01
python scripts\youtube_publish.py comments moderate COMMENT_ID --status heldForReview             # published | heldForReview | rejected; there is no posting command
```

`channel.json` declares state; omitted keys are left alone: `branding` (`description`, `keywords` as a list, `defaultLanguage`, `country`, `unsubscribedTrailer` video id), `banner` (image path), `watermark` (`{image, timing, position}` or `null` to unset) and `sections` (an ordered list such as `{"type": "singlePlaylist", "playlist": "PL..."}` shelves; types: singlePlaylist, multiplePlaylists, allPlaylists, recentUploads, popularUploads, completedEvents, liveEvents, upcomingEvents). The API cannot read back a banner image or watermark, so what `sync` last applied is remembered by file hash in `channel_state.json` next to the token and the diff is computed against that. Sections are matched by type and playlist, deleted, reordered with the fewest moves and added.

| Extra call | Quota |
| --- | --- |
| `captions.list`, `captions.delete` | 50 |
| `captions.update` | 450 |
| `playlists.update`/`delete`, `playlistImages.insert`/`update`, `channels.update`, `channelBanners.insert`, `watermarks.set`/`unset`, `channelSections.insert`/`update`/`delete`, `comments.setModerationStatus` | 50 |
| `playlistImages.list`, `channelSections.list`, `commentThreads.list` | 1 |
| Analytics `reports.query` | separate Analytics quota |

Costs for the newer calls follow Google's quota table; the local meter is an estimate, the API remains the authority.
