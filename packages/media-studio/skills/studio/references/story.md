# Story

Select the story structure from the brief. The hook, hero, reversal and proof templates below are options for forms that benefit from them. For education, fiction and conceptual animation, use the requested organizing idea and judge the result against the intended viewer experience.

Write the brief, thesis and script from the source in context, in this turn. Infer structure, tone and length. Do not generate TTS.

Contents: Brief and thesis · Spine · Writing for the ear · No fluff · Explainer path · Dramatised incidents · Technical story beat map · Diagnose first · Tools

## Brief and thesis

The thesis is one sentence: what the viewer can do or stop doing afterwards. It goes in `viewerPromise`. A second promise is a second film.

`story/screenplay.json` (`schemas/screenplay.schema.json`):

- Film: `hook`, `emotionalTarget`, `audience`, `viewerPromise`, `wpm` (default 150; slower for `documentary` and `ai-trust`).
- Scene: `id`, `narration`, `sceneRole`, `viewerQuestion`, `wiifm` (outcome or identity, never a feature name), one `emphasis`, `truth`, `pauseBeforeSeconds`, `holdAfterSeconds`, `musicCue`, and `story.beforeState`, `.tension`, `.openLoop`, `.payoff` as they apply.
- Mark `heroMoment: true` when the chosen form has a central reveal.
- `product-screencast`: default `visualMode: screen`, `uiProof` on every product beat, scenes as a causal chain.

Pronunciation goes in a lexicon or SSML layer at synthesis; never respell the script. Run `scripts/check_script_terms.py` on the locked script before any speech spend: it blocks on any undecided acronym, brand or name.

Run in order:

1. Keep the draft as `story/screenplay.draft.json`, then cut.
2. Write `story/screenplay.json`, `story/narration.md` (one scene per heading) and `story/locked-script.txt` (the exact spoken text).
3. `node scripts/lock-facts.mjs <jobRoot>` writes `story/fact-lock.json`. `validate-picture-inputs.mjs` refuses narration whose numbers differ from it.
4. With `story/storyboard.json` in place: `python scripts/write-story-review.py <jobRoot> --judgments qa/story-judgments.json` writes `qa/story-review.json`. Missing judgments give `MALFORMED_INPUT`.

## Spine for a dramatic or verified product arc

One option uses hook, stakes, characters, tension and payoff:

```text
Question → Stakes → Wrong intuition → Complication → Reveal → Demonstration → Implication → Takeaway
```

A single-beat clip runs question → reveal → takeaway.

| `sceneRole` | Viewer job |
| --- | --- |
| `hook` | Open on the payoff or the tension. Match the title's promise. Open a loop. |
| `before` | Felt cost: the stakes. Name who wants what. |
| `tension` | The normal way breaks. |
| `reveal` | Picture first, name it after. |
| `proof` | One hard case, number or evidence. |
| `trust` | Human control: who decides, and the result they own. |
| `hero` | The one protected moment. |
| `payoff` | Close the loop, then hold. |
| `cta` | One next step. |
| `bridge` | Only when the cut would otherwise confuse. |

- Cut the greeting, logo, agenda and nav tour, even for an internal audience.
- Goal → obstacle → escalation → complication → reversal → payoff. A stretch with no obstacle is a lecture: cut it or give it stakes.
- Turn around the midpoint: what the viewer believed stops being true.
- Joins: start the next scene's voice over the old picture (J-cut) or run the voice into the new picture (L-cut). Not on `screen` beats: `validate-sync.mjs` fails a screen more than 40 ms after the first content word.

The legacy product rubric in `write-story-review.py` expects first scene `hook`; a `before` scene ahead of the hero; hero outside the first 3 scenes, `holdAfterSeconds` ≥ 1.0, and `silenceOnReveal` or `musicCue` `silence` or `sting`; `trust` or `proof` within 3 scenes after it, or a recorded judgment.

## Story structure follows the chosen form

See `creative-formats.md` before imposing a beat map. A software demonstration needs a recognizable problem, the named
product, the actual mechanism and the result. A fictional story,
documentary, musical film, non-linear puzzle, abstract animation,
"day in the life", product concept or future vision can use very different
shapes. Fictional people, invented settings and readable imagined
interfaces are available to all of them, within the product's own policy
(`brand.generatedPeople`, `product-profiles.json`). No blur, watermark or
fixed beat formula follows from an asset being synthetic.

For a **current-product** movie, establish who/where, the task
and why it matters; show the real screen action and visible result.
Generated human-world context is welcome. A short teaser can
compress the chain without becoming a tab montage.

For a **fictional, conceptual, or speculative** film, choose the
appropriate creative structure: classical drama, aspiration, vignette,
documentary-style reconstruction, non-linear climax-first, mood-piece,
design film, visual experiment or abstract message. Develop characters,
world, stakes, intentional moments, emotional changes, payoff or
meaning as appropriate. A future screen can be completely fabricated
and shown clearly—it is the *point* of the vision film.

For a **hybrid**, mix real capture with fictional context and proposed UI as the story needs. Do not impose blur on synthetic source data.
Any real customer/patient material requires ordinary appropriate
permissions independently of the style.

Hook, narration, visuals and editing should serve the audience and
chosen film form; choose clear arcs rather than a compulsory chronology.
A thematic or emotional payoff is valid in a non-product
film. Keep the final review specific to its declared purpose.

## Writing for the ear

- One idea per scene, one thought per sentence, short sentences.
- Set pauses and holds; do not pad the speech.
- Do not narrate visible chrome. Name the result after it appears.
- If the voice names a config or integration, a scene shows it.
- A line names only what the cursor will move to: one target per beat.
- One voice per film or series, from `skills/produce/references/voice-recipes.md`. Clones are for Example Health films, or a job where the owner asks for one.
- Stakeholder Q&A: `speaker` `ryan`, `vivian` or `aiden` on a labeled question card. The host carries most lines.

## No fluff

Every line changes what the viewer knows or does, or it is cut. One idea is said once. Cut greetings, "in this video", recaps, talk about how the film was made, version chatter, jargon and filler words.

- Hook: the first sentence fits 5 seconds, at most 12 words at 150 wpm.
- Promise: a content word of `viewerPromise` (or the first scene's `wiifm`) is spoken inside those words.
- Marketing cuts: pain or payoff on screen inside 2 seconds (`review` skill).

## Explainer path

Build the block (`schemas/explanation.schema.json`), then wrap it in the spine. Do not ship it as sequential slides.

- Required: `core_idea` (the core idea in one sentence a viewer can reuse at work), `plain_explanation` (2 to 4 sentences), `takeaway`.
- Optional: `analogy`, `real_example` (`FACT`), `misconception` (feeds Wrong intuition), `visual_plan` (for the storyboard).

Show, then tell. Define jargon once.

## Dramatised incidents

```text
real incident → premise → character objective → conflict → escalation → technical complication → reversal → payoff
```

Comedy stays inside the telling: earnest goal, small plausible obstacle, escalation through a technical misunderstanding, the "fix" reveals the real system rule, the payoff teaches without humiliating real people. Tag every beat. Fictionalize before any external share.

## Technical story beat map

`programForm: technical-story`. One change, 5 to 8 minutes, a mini technical documentary. Evidence serves the story.

> Show me what happened. Explain why it happened. Show me where it happens. Tell me why I should care.

| Target | Beat |
| --- | --- |
| 0:00 | Hook, 10 to 20 s: the problem, not the UI |
| 0:20 | Real product scenario, synthetic data |
| 1:00 | The weird behaviour |
| 1:45 | What is actually happening: small flow diagram |
| 2:30 | Code reveal, 5 to 20 lines: product behaviour → question → code → explanation → product result |
| 4:00 | The fix: before/after, one beat with two states |
| 5:00 | Replay the product |
| 6:00 | What this means: implications, edge cases, uncertainty |

A shorter film compresses every beat and drops none.

- Every code or log beat says what, why and consequence, then the human consequence: a dropped webhook is a customer waiting.
- Name each beat's markup. `kit/screencast/render-overlay.mjs` does dim, box, arrow, label and note. One highlight at a time.
- `render-code.mjs`: real excerpt, real line numbers, commit on the card. Never a full-file scroll.
- Change the picture because the story moved, never on a timer.
- Never record real user data (`PIPELINE_BLOCKED`).
- Never make an addendum video, even for one wrong section. Re-record it and re-cut the master.

## Diagnose first

Fix the failing stretch. Do not sprinkle effects on a cut that lands.

| Retention shape | Failing part |
| --- | --- |
| First-30-second cliff | Hook |
| Steady slide | Pacing |
| Late drop | Payoff |

| Failure mode | Fix |
| --- | --- |
| Wall-to-wall speech, no pause around the point | Pause, hold, `musicCue: silence` |
| One visual held across more than one idea | New scene or archetype |
| Narration repeats words on screen | Cut one |
| No contrast (old/new, cost/relief) | Add `before` or `tension` |
| Payoff rushed, or a long close after it | Hold it; cut the close |
| Same rhythm every scene | Vary pause, hold, energy |
| Opening is a greeting, logo reel or agenda | Rewrite the hook |
| Same archetype twice with no reason | Change the archetype |
| Every beat a type-on-dark slide | Use the archetype kit |
| Ken Burns on a screenshot, or frozen UI | Real captured WebM |
| Feature tour posing as a demo | Rebuild on one outcome |
| Instant-perfect AI result | Show the human control |

Screencasts: Recast owns cursor, clicks and zoom. Do not invent another overlay stack. `render-overlay.mjs` is markup over Recast's output, not a second cursor.

## Tools

| Technique | Provider | Refuse |
| --- | --- | --- |
| Music bed | Accepted, licensed bed asset, then `Finish-Media.ps1 -Speech -Music` | Bed under a screencast hero; one-pass loudnorm |
| Silence | `musicCue: silence`, pause, hold | Music in every gap |
| Register | Azure style per line (`generate` skill) | Styles outside the voice's catalog |
| Text callout | `onScreen`, up to 4 words | Repeating the voice |
| B-roll | Accepted plates, `gpt-image-2.5-flare` stills | Synthesized UI, metrics, testimonials |
| Accent | `sfxCue`, `silenceOnReveal`, `transitionAudio` | Wall-to-wall bed |

## The story gate, by film type

Run it before any capture, generation or voice, for every product:

```text
node scripts/check-story.mjs <brief.json> [--brand <brand.json>]
node scripts/check-story.mjs --types
```

Pick the film type that is true of the film: `product-marketing`, `feature-demo`, `tutorial`, `explainer`,
`social-cut`, `founder-pitch`, `internal-update`, `story` or `non-narrative`. Each has its own required beats and
brief; `kit/marketing/README.md` has the table. A tutorial is not asked for a call to action, and a marketing film is
not excused from setting a scene.

What the gate checks is structure. It cannot tell whether a viewer can follow the film; the review of the encoded file
still decides that.

| Standard | Where it is enforced |
| --- | --- |
| Hook inside five seconds, about 12 words, picture, text and voice agree | `story.hook-first`, `story.hook-length`, `story.hook-plan.*` |
| Context after the hook and before the product | `story.context`, `story.context-late`, `story.order` |
| One problem, the product by name, proof, a changed result | `story.problem`, `story.product-named`, `story.demonstration`, `story.proof-ui`, `story.payoff` |
| Emotional before and after, a useful payoff | `story.narrative.emotionalBefore`, `.emotionalAfter`, `.change`, `.viewerValue` |
| Value before the ask, one call to action | `story.cta-last`, `story.cta-single`, `story.cta-text` |
| One scenario and one thread, momentum, craft, per-channel fit | Reviewer judgment on the encoded file (`review` skill) |

A rule that does not fit a film is waived with a reason in `storyOverrides`, which is logged. Do not make a film
louder to pass a rule: suspense, exaggeration and effects are not requirements, and nothing here asks for them.
