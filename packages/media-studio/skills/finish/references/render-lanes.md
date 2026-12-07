# Render lane
Renders and encodes prefer E2B with a template containing the required tools. Use Daytona for workloads E2B cannot satisfy. Capture can run in the same E2B sandbox when its browser and capture dependencies are present. Report the lane, the box size, the minutes and the job's cost.

Use `node <AgentHub>/scripts/e2b-run.mjs --owner <project> --template <template>` with a template containing Node, Python, ffmpeg and headless Chrome libraries. The sandbox is deleted when the command ends. The existing Daytona runner supplies a prebuilt tool image when an E2B template cannot meet the workload.

1. `node scripts/pack-render-bundle.mjs <job>/render` copies `render-program.mjs` and every module it loads.
2. Pack the job's props, public assets and the bundle into one tar file (no credentials, customer data or PHI).
3. Render, and pull the file back with a hash check:
   `node <AgentHub>/scripts/e2b-run.mjs --owner <project> --template <template> --minutes 60 --put job.tar=/home/user/job.tar --get /home/user/job/out.mp4=<job>/out/candidate.mp4 --script render.sh`
   where `render.sh` unpacks the tar to `/home/user/job`, runs `npm ci` in `packages/media-studio/kit`, then
   `node /home/user/job/render/scripts/render-program.mjs --kit <kit> --composition <Name> --props <props> --out /home/user/job/out.mp4 --voice-seconds <n> --cli <remotion-cli.js>`.
   The command sends the committed revision only. A kit change that is not committed is not on the box.
4. Master loudness and mux as before (`Finish-Media.ps1`).

Split a long program across boxes by scene and join the parts; each part is accepted only when its hash matches. Use E2B for supported existing jobs, including those with older Daytona snapshots.

The kit's Briefing composition was rendered on a remote box on 2026-11-24 (90 frames at 1600x1000 in 3 s on 8 cores). A full program with narration and product clips has not been.

Screen-stage runs (`kit/screencast/render-stage.mjs`) use the same lane: one WebGL2 pass per frame, `--gl=swangle` on a box with no GPU, 60 fps. Measured 2026-11-25 on 8 vCPU: 432 frames at 1920x1080 in about 90 s. Capture and gates run on the box too (`tests/fixtures/screen-stage/proof-box.sh` is the whole proof).

If the selected remote lane is unavailable, use another supported lane or report the blocker. Do not start a droplet or VM, and do not render on this PC.
