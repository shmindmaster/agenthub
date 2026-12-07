# Capture

## Workflow contract

1. Use the approved picture plan, authorized synthetic target, and locked lines or voice timing when required.
2. Run browser and capture preflight, then record each approved beat and verify the observed action against the planned result.
3. Hand `compose` the clips, per-beat evidence, recordings manifest and hash-bound receipt.
4. If preflight or evidence fails, keep the previous accepted take and record a new candidate only for the failed beat.

Read the contract `../../studio/references/product-picture.md` first. Screen beats are real WebM plus Recast. PNGs are posters only, never the picture of a `screen` beat, even when a take is late.

Work only in the external job workspace, because the product repository is read-only. Scripts, traces, recordings, manifests, auth state and reset evidence all stay there. Never add a capture test, helper or file to the product repo. A needed product or seed change is readiness feedback for a separate task.

Capture only an owner-authorized synthetic tenant or sandbox with fictional data. Never show real customer tickets, names or PII, write to customer systems, or copy cookies or signed-in browser profiles. Production capture needs an approved sign-in route and stays read-only.

## Browser

Run deterministic Playwright takes in an E2B sandbox with browser, ffmpeg, fonts, and the kit dependencies installed. Transfer the synthetic job bundle into the sandbox and recover the clips, action logs, traces, manifest and receipt together before the sandbox expires. Use the same recording and evidence gates as any capture lane. Verify resolution, frame pacing, pointer movement and the live application result in the recovered footage. Record the sandbox template and source revision in the job notes. For personal workspace runs, use `pwsh -NoProfile -File C:/Repos/shmindmaster/agenthub-private/scripts/e2b-run.ps1 --owner <project> --template <browser-capable-template>` with `--put`, `--get`, and `--script` for this transfer and execution. Its committed-HEAD input excludes uncommitted kit changes.

E2B Desktop supplies a virtual Linux desktop when a graphical interaction is required. E2B's cloud-browser guide uses a separate Kernel service and key, so check its availability before choosing that route. See [E2B computer use](https://docs.e2b.dev/use-cases/computer-use) and [E2B cloud browser](https://docs.e2b.dev/use-cases/remote-browser). Deterministic takes are Playwright CLI or Test from the external workspace. Exploratory looks use the running surface's browser where `registry/fleet-profile.json` `hostSurfaces` records `browser.isolated: true`, and happen before the take. Never write a host-specific browser tool name into a storyboard, manifest or script.

## References

- `references/recording.md`: Read when writing `scenes.mjs`, recording multiple ratios or a native mobile app, or hitting Recast limits (`autoZoom`, `.recast-tmp`), uploads, selects or filled inputs.
- A product-specific capture note supplied by the project workspace: read it when capturing that product. Do not add product names, deployed routes or demo sign-in details to this package; they belong in the capture plan.
- A product pronunciation lexicon supplied by the project workspace: read it when checking how that product's terms are spoken. Do not add a client lexicon to this package.

Read when executing this skill for its detailed commands and gates. [Workflow detail](capture-detail.md)

For consulting profiles, load [consulting communication](../../studio/references/consulting-communication.md). Capture source, action, human decision and held result legibly at the delivered viewing size. Carry actor/object/action/response/result/significance from uiProof. Keep proposed diagrams visibly distinct from supported connections.
