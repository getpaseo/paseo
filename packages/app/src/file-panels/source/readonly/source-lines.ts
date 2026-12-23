import type { HighlightToken } from "@getpaseo/highlight/themes";
import {
  highlightEngineLoader,
  type HighlightEngine,
  type HighlightEngineLoader,
  type HighlightStep,
} from "@/utils/highlight-cache";

/** JavaScript time per slice; the rest of the frame stays free for input and rendering. */
const SLICE_BUDGET_MS = 12;
const PLAIN_LINES_PER_UNIT = 2000;
// Android has 256 span-priority slots. A colored source fragment uses five:
// color, size, font family, line height, and the fragment marker. At most 51
// tokens fit even when every token has a color.
const MAX_HIGHLIGHTED_TOKENS_PER_LINE = 51;

/** Where the highlighter comes from. */
type HighlightEngines = Pick<HighlightEngineLoader, "getEngine" | "ensureLoaded">;

type SourceLineSteps = Generator<HighlightStep, HighlightToken[][], void>;

function limitRowTokens(tokens: HighlightToken[]): HighlightToken[] {
  if (tokens.length <= MAX_HIGHLIGHTED_TOKENS_PER_LINE) return tokens;
  return [{ text: tokens.map((token) => token.text).join(""), style: null }];
}

/**
 * Takes steps for one slice. Returns whether they are done, or the work to wait for before the next
 * slice.
 */
function advanceSliceBudget(
  steps: SourceLineSteps,
  onLines: (lines: HighlightToken[][]) => void,
  isCancelled: () => boolean,
): boolean | Promise<void> {
  const deadline = performance.now() + SLICE_BUDGET_MS;
  do {
    const step = steps.next();
    if (step.done) {
      onLines(step.value.map(limitRowTokens));
      return true;
    }
    if (step.value instanceof Promise) return step.value;
    if (step.value) onLines(step.value.map(limitRowTokens));
  } while (!isCancelled() && performance.now() < deadline);
  return false;
}

function scheduleSourceLineSlices({
  steps,
  onLines,
  isCancelled,
}: {
  steps: SourceLineSteps;
  onLines: (lines: HighlightToken[][]) => void;
  isCancelled: () => boolean;
}): () => void {
  let cancelSlice: (() => void) | null = null;

  function scheduleNext() {
    if (!isCancelled()) cancelSlice = scheduleSlice(runSlice);
  }

  function runSlice() {
    if (isCancelled()) return;
    const outcome = advanceSliceBudget(steps, onLines, isCancelled);
    if (outcome === true) return;
    if (outcome === false) {
      scheduleNext();
      return;
    }
    cancelSlice = null;
    void outcome.then(scheduleNext);
  }

  cancelSlice = scheduleSlice(runSlice);
  return () => {
    cancelSlice?.();
    // A highlighter holds engine memory between slices until its steps are closed.
    steps.return([]);
  };
}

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
  engines: HighlightEngines = highlightEngineLoader,
): () => void {
  let cancelled = false;
  let cancelScheduled: (() => void) | null = null;

  function startSteps(steps: SourceLineSteps) {
    if (cancelled) return;
    cancelScheduled = scheduleSourceLineSlices({
      steps,
      onLines,
      isCancelled: () => cancelled,
    });
  }

  function startHighlighted(engine: HighlightEngine) {
    startSteps(
      engine.highlightCodeInSteps(input.content, input.filename, {
        firstLines: input.firstLines,
      }),
    );
  }

  function cancel() {
    cancelled = true;
    cancelScheduled?.();
  }

  if (input.presentation === "plain") {
    startSteps(plainLinesInSteps(input.content));
    return cancel;
  }

  const engine = engines.getEngine();
  if (engine) {
    startHighlighted(engine);
    return cancel;
  }

  void engines.ensureLoaded().then((loaded) => {
    if (cancelled) return undefined;
    if (loaded) {
      startHighlighted(loaded);
    } else {
      startSteps(plainLinesInSteps(input.content));
    }
    return undefined;
  });

  return cancel;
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
