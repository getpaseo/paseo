import type { HighlightEngine } from "./highlight-cache";

// GPUI runs on V8, so it takes the Pierre engine and not the `.native` fallback Metro
// would pick. It skips `ensureHighlightReady`: the V8 host only runs V8's own tasks
// after a JavaScript task, so an asynchronous compile can hang while the app is idle.
// Outside a browser the engine may compile synchronously on first use, at any size.
export function loadHighlightEngine(
  importEngine: () => Promise<HighlightEngine> = () => import("@getpaseo/highlight"),
): Promise<HighlightEngine> {
  return importEngine();
}
