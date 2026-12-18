import type { HighlightToken } from "@getpaseo/highlight/themes";
import { ensureHighlightEngineLoaded, getHighlightEngine } from "@/utils/highlight-cache";

/** JavaScript time per slice; the rest of the frame stays free for input and rendering. */
const SLICE_BUDGET_MS = 12;
const PLAIN_LINES_PER_UNIT = 2000;

/**
 * Splits `content` into source lines, highlighted or plain, a time slice per task so a large file
 * never blocks the JavaScript thread. Highlighting reports `firstLines` lines highlighted, the
 * rest plain, before the whole file. Returns a cancel function.
 */
export function buildSourceLines(
  input: {
    content: string;
    filename: string;
    presentation: "highlighted" | "plain";
    firstLines: number;
  },
  onLines: (lines: HighlightToken[][]) => void,
): () => void {
  let cancelled = false;
  let cancelSlice: (() => void) | null = null;

  function startSteps(steps: Generator<HighlightToken[][] | undefined, HighlightToken[][], void>) {
    if (cancelled) return;
    cancelSlice = scheduleSlice(runSlice);
    function runSlice() {
      if (cancelled) return;
      const deadline = performance.now() + SLICE_BUDGET_MS;
      do {
        const step = steps.next();
        if (step.done) {
          onLines(step.value);
          return;
        }
        if (step.value) onLines(step.value);
      } while (performance.now() < deadline);
      cancelSlice = scheduleSlice(runSlice);
    }
  }

  if (input.presentation === "plain") {
    startSteps(plainLinesInSteps(input.content));
  } else {
    const engine = getHighlightEngine();
    if (engine?.highlightCodeInSteps) {
      startSteps(
        engine.highlightCodeInSteps(input.content, input.filename, {
          firstLines: input.firstLines,
        }),
      );
    } else {
      void ensureHighlightEngineLoaded().then((loaded) => {
        if (cancelled) return undefined;
        if (loaded?.highlightCodeInSteps) {
          startSteps(
            loaded.highlightCodeInSteps(input.content, input.filename, {
              firstLines: input.firstLines,
            }),
          );
        } else {
          startSteps(plainLinesInSteps(input.content));
        }
        return undefined;
      });
    }
  }

  return () => {
    cancelled = true;
    cancelSlice?.();
  };
}

/**
 * Runs `slice` once the JavaScript thread is idle. React Native runs idle callbacks after pending
 * events and renders without waiting for a frame; a zero timeout waits for the next frame.
 */
function scheduleSlice(slice: () => void): () => void {
  if (typeof requestIdleCallback === "function") {
    const id = requestIdleCallback(slice);
    return () => cancelIdleCallback(id);
  }
  const timer = setTimeout(slice, 0);
  return () => clearTimeout(timer);
}

function* plainLinesInSteps(content: string): Generator<undefined, HighlightToken[][], void> {
  const lines: HighlightToken[][] = [];
  let from = 0;
  for (;;) {
    const end = content.indexOf("\n", from);
    lines.push([{ text: content.slice(from, end === -1 ? content.length : end), style: null }]);
    if (end === -1) return lines;
    from = end + 1;
    if (lines.length % PLAIN_LINES_PER_UNIT === 0) yield;
  }
}
