const ELLIPSIS = "…";

/**
 * The word-boundary truncations of `text`, shortest first: "Ten second stream" gives "Ten…" and
 * "Ten second…". Cutting at a word keeps whitespace out from before the ellipsis.
 */
export function tailEllipsisCandidates(text: string): string[] {
  const words = text.trim().split(/\s+/);
  return words.slice(1).map((_, index) => `${words.slice(0, index + 1).join(" ")}${ELLIPSIS}`);
}

/**
 * The middle truncations of `text`, keeping whole words at both ends: a long paired model name
 * such as "Fusion (GPT-6.2 Astra High Thinking + Claude Haiku 5.5 Medium)" yields
 * "Fusion…Claude Haiku 5.5 Medium)", "Fusion (GPT-6.2…Haiku 5.5 Medium)" and so on. The end of
 * the name stays readable, so pairings that share a long prefix no longer truncate the same way.
 * Candidates are ordered shortest first, preferring a longer tail within one word count.
 */
export function middleEllipsisCandidates(text: string): string[] {
  const words = text.trim().split(/\s+/);
  if (words.length < 3) return [];
  const candidates = new Set<string>();
  for (let kept = 2; kept <= words.length - 1; kept += 1) {
    for (let head = kept - 1; head >= 1; head -= 1) {
      const tail = kept - head;
      const start = words.slice(0, head).join(" ");
      const end = words.slice(words.length - tail).join(" ");
      candidates.add(`${start}${ELLIPSIS}${end}`);
    }
  }
  return Array.from(candidates);
}

export type TailEllipsis =
  | { kind: "measuring" }
  | { kind: "full" }
  | { kind: "truncated"; text: string }
  /** Not even the first word fits: the platform ellipsis cuts inside it, where no space can sit. */
  | { kind: "clipped" };

/** Widths in points, measured from the rendered text. */
export interface TailEllipsisMeasurements {
  /** The space the text may take, up to its full width. */
  boxWidth?: number;
  fullWidth?: number;
  /** One per `tailEllipsisCandidates` entry, in the same order. */
  candidateWidths: readonly (number | undefined)[];
}

/** Sub-point slack for widths the layout rounds differently from the text it measures. */
const ROUNDING_SLACK = 0.5;

export function resolveTailEllipsis(input: {
  candidates: readonly string[];
  measurements: TailEllipsisMeasurements;
}): TailEllipsis {
  const { boxWidth, fullWidth, candidateWidths } = input.measurements;
  if (boxWidth === undefined || fullWidth === undefined) return { kind: "measuring" };
  if (fullWidth <= boxWidth + ROUNDING_SLACK) return { kind: "full" };
  if (input.candidates.some((_, index) => candidateWidths[index] === undefined)) {
    return { kind: "measuring" };
  }
  for (let index = input.candidates.length - 1; index >= 0; index -= 1) {
    if ((candidateWidths[index] ?? Infinity) <= boxWidth) {
      return { kind: "truncated", text: input.candidates[index] };
    }
  }
  return { kind: "clipped" };
}
