# Studio

## Workflow contract

1. Use the media request and the job root if one exists.
2. Read the job status first, reuse passed artifacts, and resume at the earliest missing or invalid stage.
3. Return the final candidate and review verdict, or the last completed stage and exact next input.
4. If a required approval or dependency is missing, preserve accepted assets and stop at that stage.

One idea in, one finished film out. This skill is the conductor: it runs the filmmaking phases in order, makes each produce a file, checks the file, and resolves reviews using the recorded authority. It calls the other skills for the craft.

## Rules

<HARD-GATE>
Use the [Studio authority rules](../SKILL.md#rules) at each phase. Record delegated internal decisions in the job, keep any explicitly reserved reviews, and verify spend and publication authority independently.
</HARD-GATE>

- **Recommend, then resolve only what matters.** Follow `SKILL.md` and `creative-intake.md`: infer known context, use the requested treatment and proceed. Resolve consequential missing choices from the brief and ordinary production judgment; when one remains genuinely open, ask zero to three concise questions with a recommended default. Quick Create, Creative Studio and Advanced Production share the same pipeline. Do not re-ask settled preferences or approvals; show the actual estimated cost before paid work.
- **Plan for the named format.** Record the intended picture and sound per beat, including deliberate repetition, text and holds. Treat the picture diagnostics as editorial signals; add `--enforce-overlap` and `--enforce-style` only when the brief calls for the standard briefing mix.
- **Cheapest lane that passes.** Use `route_media.py` and the voice recipes in `../../produce/references/voice-recipes.md`. Pick the cheapest authorized lane that passes QA. Choose DragonHD Emma2 or Andrew2 for a new walkthrough and Ava as fallback. Use Deepgram Haley batch synthesis for prepared support prompts. Show the budget in `breakdown.json` before any paid step.
- **Know every capability.** Run `route_media.py --catalog` before planning pictures: it lists every lane, scripted or by hand, with its mode (script, api, connector, browser), cost and how to run it. A browser lane (IrukaDark clips, Manus) is as legitimate as a scripted one: drive the owner's signed-in Chrome, never enter credentials or card details, ask before each download, judge the file before accepting it.
- **Gates before spend, frames before verdicts.** Run the free offline gates before voice or image spend; look at the frames before anything is called good.
- **Subagents with a ledger.** Independent parts (voice takes, assets) run in parallel, up to five at once; each task names its model; a fresh reviewer checks each deliverable; `plan/ledger.md` records task, agent, model, result and evidence.
- **Declare the deliverable.** Silent video, audio, stills and storyboard jobs set `deliverable` in `job.json` so the status asks only for what they produce, and a brief with named features, languages, a CTA, length, framing or a final hold gets `story/requirements.json` (`phases.md`, script `brief.md`).
- **Resumable.** Everything lives in the workspace. A new session reads `production_status.py`, not the conversation.

Read when executing this skill for its detailed commands and gates. [Workflow detail](studio-detail.md)
