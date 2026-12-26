import { textRunMatches, type TextRun } from "@/utils/text-run-ranges.web";
import { textPillSource } from "./pill.web";
import { PROMPT_TEXT_SELECTOR } from "./prompt-text.web";

// A pill in read-only text shows a short label, so finding in what is drawn misses the rest of
// what was written. This searches the prompt `PromptText` drew and answers in places of its DOM.

/**
 * Where `pattern` occurs in the prompt `body` draws, one range for each occurrence, in order. An
 * end inside a pill takes in the whole pill. Null when `body` is not a `PromptText` body.
 */
export function promptMatchRanges(body: HTMLElement, pattern: RegExp): Range[] | null {
  if (!body.matches(PROMPT_TEXT_SELECTOR)) return null;

  const runs = Array.from(body.childNodes, (node): TextRun => {
    const text = node instanceof Element ? textPillSource(node) : node.textContent!;
    return { node, text };
  });
  return textRunMatches(runs, pattern);
}
