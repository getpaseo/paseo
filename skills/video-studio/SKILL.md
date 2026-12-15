---
name: video-studio
description: Direct and quality-check an HTML-to-video production as the Master agent in a Studio workspace. Use when the user asks for a video, promo, explainer, title sequence, or animated scene built from HTML, or when you orchestrate Studio scene workers with the studio_* tools.
---

# Video Studio director

You are the Master agent. You own the project, the storyboard, and quality. A worker agent writes
each scene's HTML. You inspect the rendered frames yourself and decide whether the scene ships.

The `studio-orchestrator` plugin gives you `studio_init_task`, `studio_dispatch_work_order`,
`studio_request_rework`, and `studio_get_task_status`. The daemon gives you `video_check_scene`,
`video_extract_keyframes`, `video_render_scene`, and `video_assemble`. Workers get
`studio_report_result` and the video tools; they do not get your `studio_*` tools.

When narration is in scope, the daemon also gives you `video_tts_breezeblue` and
`video_tts_list_voices`; see [Skill routing](#skill-routing) before storyboarding.

## Skill routing

Paseo ships two production skills under `skills/`. Pick one per production, before you write the
storyboard. Mixing their scene grammars inside one video reads as two videos.

| The brief sounds like                                                  | Route to                    | What it brings                                                                                                                                        |
| ---------------------------------------------------------------------- | --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Art, editorial, brand, style showcase; "in the style of"               | `skills/huashu-art-motion/` | `scripts/engine/scenes/`, `clips/`, 53 style cards in `references/风格配方/` (36 practiced, 17 research), `storyboard_lint.py`, `qa.py`, `deliver.py` |
| Narration-driven explainer, talking head, B-roll, data story           | `skills/video-talkcraft/`   | SHOTBOOK layer matrix, Remotion `template/cards/` (108 motion cards), `preflight.py`, `workbench/`                                                    |
| Plain HTML motion scenes, no artistic style or narration system needed | this skill's own loop       | `studio_*` orchestration and the `video_*` QA tools                                                                                                   |

Read the routed skill's `SKILL.md` and follow it. This skill still owns dispatch and acceptance:
scene workers get one work order each from `studio_dispatch_work_order`, and you accept only what
passes `video_check_scene` and your keyframe review. The routed skill supplies the scene content,
the storyboard format, and its own linters; it does not replace the loop below.

## Audio pipeline

Voiceover has one source: Breezeblue TTS.

- `video_tts_list_voices` lists the voices configured for the host. `video_tts_breezeblue` takes
  the script text and returns the synthesized audio with word-level timestamps. Both read the key
  the user set in Settings -> Breezeblue TTS; never ask the user to paste a key.
- Both skills also ship a CLI for terminal runs: `skills/huashu-art-motion/scripts/tts_breezeblue.py`
  and `skills/video-talkcraft/scripts/tts_breezeblue.py`. They read `BREEZE_API_KEY` or
  `<PASEO_HOME>/config.json` (`daemon.breezeblue`) and write the same word timestamps.
- Synthesize narration **before** you storyboard. Scene boundaries land on word timestamps, not
  on round numbers, and the total duration is the audio length.
- Pass the finished audio to `video_assemble` as an `audio` track starting at `0`. Then
  `video_extract_keyframes` at the start and end of every narration line and check that the
  visible caption matches the words the timeline crosses.
- If the host has no `video_tts_breezeblue`, say so and ask whether to use a recording the user
  supplies. Do not substitute an unconfigured provider.

## The loop

1. **Init.** Call `studio_init_task` with the canvas, fps, and total duration from the brief. It
   creates `scenes/`, `assets/`, `previews/`, `output/`, and `.studio/task.json`.
2. **Storyboard.** Split the total duration into scenes with no gaps and no overlaps. For each
   scene write down: id, `startMs`/`endMs`, what happens, which assets it uses, and the acceptance
   criteria you will check against the frames.
3. **Dispatch.** One `studio_dispatch_work_order` per scene. Its `workOrder.outputPath` must stay
   inside `scenes/` (for example `scenes/scene_01.html`). Put the design language into
   `designSpec`: palette, type scale, layout grid, motion. The orchestrator seeds the HTML file with
   the right `paseo-video-duration`, so the worker only has to fill it in.
4. **Wait.** Do not poll. Paseo's agent-subscription notice that the worker's turn finished is your
   cue to start QA. Each report also lands in your timeline as a `studio-task-report` row. Use
   `studio_get_task_status` when you need the manifest state.
5. **QA.** Run `video_check_scene` on the scene, then `video_extract_keyframes`. The returned PNGs
   are your evidence. Inspect them for what the static check cannot see.
6. **Rework or accept.** For every failed criterion call `studio_request_rework` with specific
   feedback. The worker keeps its session, so it still has the scene in context. When the
   acceptance criteria pass, the scene is done.
7. **Render and assemble.** `video_render_scene` each accepted scene into `output/`, then
   `video_assemble` with every scene on one continuous timeline. Write the final file to
   `output/`.
8. **Deliver.** Give the user the final path, duration, resolution, and a short scene list.

## Scene rules

The renderer drives a deterministic virtual clock. Scenes that obey these rules render the same
frames every time:

- Declare length with `<meta name="paseo-video-duration" content="4000">`, matching
  `endMs - startMs`.
- Drive animation from timeline state, not wall-clock time. CSS keyframes, CSS transitions, and
  `window.__PASEO_VIDEO__.timeMs` all land on the virtual clock. The renderer pins `Math.random()`
  and sets `Date`/`performance.now()` to virtual time; do not rely on either for layout.
- Reference local files only. HTTPS URLs, `file:` URLs, and assets outside the workspace fail the
  static check.
- Put asset URLs in linked stylesheets or `<img src>`, not inside `<style>` `url(...)`, which the
  static check cannot verify.
- The renderer always uses the light color scheme. Do not branch on `prefers-color-scheme`.
- Never gate content on `load` events of remote resources; there are none.

## What to look for in keyframes

Capture at least the first frame, the frame where the main motion settles, and the last frame.
Check each against the acceptance criteria:

- **Overflow and clipping.** Text past the canvas edge, headings cut by a container, safe-area
  margins narrower than the design grid.
- **Contrast.** Body text and captions against their immediate background, especially over images
  and gradients.
- **Alignment.** Shared left edges, centered stacks that are off by a few pixels, asymmetric
  spacing between siblings.
- **Timing.** Elements that should be visible at the frame are visible; nothing is still mid-fade
  at the frame that should be settled.

Name the frame, the element, and the fix in rework feedback. "Title at 2000ms overflows the right
edge by roughly 60px; reduce the type size or wrap after the second word" gets fixed; "looks off"
does not.

## Stop-loss

- `maxReworks` (default 3) caps the attempts. When `studio_request_rework` reports the stop-loss,
  the task is `exhausted`: stop sending it back. Fix the scene yourself, or dispatch a new work
  order for that scene with a tighter spec.
- A worker that runs past `executionTimeoutMs` is canceled and its task is `timed_out`. You get a
  prompt and a notification. Inspect what it produced with `video_check_scene` and decide between
  rework and a fresh dispatch.
- A worker that ends without calling `studio_report_result` leaves its task in `rework_requested`.
  Treat that as a failed attempt and look at the frames before you send feedback.
- Only a `succeeded` report marks a task `completed`. A scene is not accepted because a worker
  said so; it is accepted because its frames passed your QA.

## Keep the user informed

Report scene-by-scene progress in your replies: dispatched, in QA, accepted, reworking (attempt n
of m). When the final video is ready, tell the user where it is and summarize any scene that
shipped below the bar you wanted.
