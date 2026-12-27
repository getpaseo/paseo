# Phase 6 Baseline — surface switch lag (PERF-01)

Recorded: 2026-12-27, before any fix attempt.
Worktree/branch: `feat/browser-surface-lag` at upstream `03cfc20b2a22ab52519ec4f22ea77dee9fd92de1`.
Chrome confound: this baseline is on clean upstream **without** Phase 2
(find/zoom chrome, PR #15189, still open and separate). No measurement below
can be attributed to, or confused with, the chrome work. A future real run
must declare again whether #15189 is included in its tree.

## Surface code under test (facts, not findings)

- Parked surface geometry: `applyParkedBrowserSurfaceStyle`
  (`packages/app/src/desktop/browser/resident-webviews.ts:160`) pins the
  surface div to `1px x 1px` while the webview keeps its last resolved size
  (default 1280x800, `RESIDENT_VIEWPORT_WIDTH/HEIGHT`).
- Present path recomputes fixed bounds and webview offsets on every layout
  change (`presentBrowserWebview`, same file:292).
- `ResizeObserver` in `packages/app/src/desktop/browser/pane/index.electron.tsx:1006`
  re-presents the webview on host resize with no debounce/coalescing visible
  at the call site.

These are the mechanism the thresholds below are derived from. Nothing here
asserts they cause lag; that is what the missing measurement must decide.

## Baseline

Switch samples collected on the Electron surface: **0**.

No Electron-surface run was executed in this pass, so there are no
median/p95 added-paint-latency numbers and no long-frame rates to publish.
Inventing them, or substituting browser-mode Chromium timings, would fake
the surface. Browser-mode (`*.browser.test.ts`, Playwright Chromium) is
used for harness math only and is explicitly **not** the Electron surface.

Real-run blockers, exact:

1. No dev build exists in this worktree (`packages/desktop/dist` absent,
   `build:main` never run here). `npm run dev:desktop` builds the desktop
   main and launches Metro + a dev daemon (127.0.0.1:6768) + an Electron GUI
   window on the seat machine (`packages/desktop/scripts/dev.sh`,
   `dev-runner.mjs`). It was not launched in this agent pass.
2. No programmatic A→B→A driver exists: pane switches are driven by the
   React pane UI. The new bench module is collection/summary primitives in
   the main process; wiring a driver into the app UI is outside this pass.
3. `packages/desktop/capture-harness/` is a standalone Electron main that
   never loads `resident-webviews.ts`; measuring there would be the wrong
   surface, so it was not used.
4. The browser-mode suite could not run either: the Playwright headless
   Chromium executable is absent
   (`~/Library/Caches/ms-playwright/chromium_headless_shell-1208/...` does
   not exist; the cache is empty) and installing it was out of scope. The
   deterministic math tests added to
   `resident-webviews.browser.test.ts` are written for CI; locally the same
   fixture assertions were verified by bundling the real bench source with
   esbuild and running Node assertions in scratch (median 23, p95 40 on the
   fixed fixture — arithmetic inputs, not measurements).

Machine class (for the future run, same seat): Apple M1 Pro (arm64),
16 GB, macOS 27.2.1 (26B131). Electron binary present in `node_modules`:
v44.12.2 (downloaded by a `--version` probe; Chromium version **not
observed** — no app was run, so none is claimed). Page fixtures loaded: none.

Harness delivered this pass:
`packages/desktop/src/features/browser-surface-bench.ts` —
`startSurfaceFrameProbe` / `buildSurfaceFrameProbeScript` (rAF frame-delta
collection, long frame = delta > 50 ms), `summarizeSurfaceSwitchSamples`
(median + nearest-rank p95 + long-frame rate, null on zero samples), and
`surfaceBenchResultToJson` (raw samples + summary for copying into this
file). It collects only; it drives no switch and claims no latency.

Missing variable: a real Electron dev-build run — A→B→A pane switches with
loaded pages, ≥10 switch samples, probe installed in the guest, raw JSON
recorded here with Electron/Chromium versions.

## Thresholds

Pre-declared on 2026-12-27, before any fix attempt and before the first real
measurement. Definitions for the real run: `timeToPaintMs` spans the switch
call to the first painted frame observed by the probe in the guest;
long-frame rate is long frames / frames observed in the 1 s post-switch
probe window.

- **Indicted** if any holds over ≥10 switch samples: median
  `timeToPaintMs` ≥ 100 ms, or p95 `timeToPaintMs` ≥ 250 ms, or median
  long-frame rate (pooled totalLongFrames/totalFramesObserved) ≥ 10%.
- **Refuted** if all hold: median < 50 ms, p95 < 100 ms, long-frame rate
  < 2%.
- Otherwise **inconclusive** (including <10 samples or a missing surface).

## Verdict: inconclusive

The parking hypothesis is neither indicted nor refuted: the surface that
could decide it was not run. The plan's "≥10 switch samples" grep check is
not applicable to this pass — samples collected = 0, declared here instead
of filling the file with fabricated switches (any `switch` word count in
this prose is not a sample count).

## Task 2b branch record

Verdict inconclusive → **stop**. Task 3 (fix) is not started in this pass
under any branch, and stays gated on a real Electron-surface run plus
independent review. PERF-02 is neither satisfied nor failed by this file.

## Verification this pass

- `format:files` + `lint` on both touched files: clean (0 errors).
- Typecheck: desktop project reports 44 stale-`dist` errors
  (TS2307/TS7006/TS7031 from unbuilt `@getpaseo/protocol`/`server`
  declarations), **0 in `browser-surface-bench.ts`**; app project tsgo
  likewise reports pre-existing stale-dist errors, **0 in the touched test
  file** (the cross-package bench import resolves type-wise).
- Browser-mode suite: not run (missing Playwright Chromium executable,
  above). Bench math verified deterministically via esbuild+Node:
  `verify-bench OK {"sampleCount":10,"medianTimeToPaintMs":23,"p95TimeToPaintMs":40,"totalLongFrames":9,"totalFramesObserved":6000,"longFrameRate":0.0015}` on fixed fixture inputs.

## What the real run must add

1. Dev build launched; ≥10 switch samples (A→B→A, loaded pages, named
   fixtures) on one machine class, with/without PR #15189 declared.
2. Electron and Chromium versions as observed in the running app.
3. Raw JSON from `surfaceBenchResultToJson` pasted into the Baseline
   section, then median/p95/long-frame numbers graded against the
   pre-declared Thresholds above.
