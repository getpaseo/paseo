import { textPillSource } from "./pill.web";
import { PROMPT_TEXT_SELECTOR } from "./prompt-text.web";

// A pill in read-only text shows a short label, so finding in what is drawn misses the rest of
// what was written. This searches the prompt `PromptText` drew and answers in places of its DOM.

/** One child of a `PromptText` body and the stretch of the prompt it draws. */
interface Run {
  node: ChildNode;
  start: number;
  end: number;
}

/**
 * Where `pattern` occurs in the prompt `body` draws, one range for each occurrence, in order. An
 * end inside a pill takes in the whole pill. Null when `body` is not a `PromptText` body.
 */
export function promptMatchRanges(body: HTMLElement, pattern: RegExp): Range[] | null {
  if (!body.matches(PROMPT_TEXT_SELECTOR)) return null;

  const runs: Run[] = [];
  let source = "";
  for (const node of body.childNodes) {
    const run = node instanceof Element ? textPillSource(node) : node.textContent!;
    runs.push({ node, start: source.length, end: source.length + run.length });
    source += run;
  }

  // A copy, so that neither the search nor the caller depends on the other's `lastIndex`.
  const everywhere = new RegExp(pattern.source, `${pattern.flags.replace("g", "")}g`);
  const ranges: Range[] = [];
  // Matches come in order, so the run one starts in is never behind the last one.
  let first = 0;
  for (const match of source.matchAll(everywhere)) {
    const start = match.index;
    const end = start + match[0].length;
    if (start === end) continue;
    while (runs[first]!.end <= start) first++;
    let last = first;
    while (runs[last]!.end < end) last++;
    ranges.push(rangeOver(runs[first]!, start, runs[last]!, end));
  }
  return ranges;
}

/** From `start` in the run that draws it to `end` in the run that draws that. */
function rangeOver(first: Run, start: number, last: Run, end: number): Range {
  const range = document.createRange();
  if (first.node instanceof Text) range.setStart(first.node, start - first.start);
  else range.setStartBefore(first.node);
  if (last.node instanceof Text) range.setEnd(last.node, end - last.start);
  else range.setEndAfter(last.node);
  return range;
}
