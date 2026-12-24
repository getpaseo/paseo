import { TEXT_PILL_SELECTOR } from "./pill.web";

// A pill in read-only text shows a short label, so a selection across it does not hold the prompt.
// This says which pills a selection reaches and what each one stands for. Whoever copies the
// selection writes those strings in the pills' places.

/**
 * The `PromptText` pills `range` reaches, each with what the range takes of it: its source, or ""
 * when the range only rests on one of its edges. Null when it takes in none.
 */
export function selectedPromptPills(range: Range): ReadonlyMap<Element, string> | null {
  const ancestor = range.commonAncestorContainer;
  const element = ancestor instanceof Element ? ancestor : ancestor.parentElement;
  if (range.collapsed || !element) return null;

  const pills = new Map<Element, string>();
  let tookPill = false;
  // A selection inside one pill has an ancestor below the pill itself.
  const enclosing = element.closest(TEXT_PILL_SELECTOR);
  const candidates = enclosing ? [enclosing] : element.querySelectorAll(TEXT_PILL_SELECTOR);
  for (const pill of candidates) {
    if (!range.intersectsNode(pill)) continue;
    const taken = takesIn(range, pill);
    tookPill ||= taken;
    pills.set(pill, taken ? pill.getAttribute("data-token-source")! : "");
  }
  return tookPill ? pills : null;
}

/**
 * Whether `range` selects something of `pill`: a character of its label, or its icon. A boundary
 * resting on either edge of the pill selects nothing of it.
 */
function takesIn(range: Range, pill: Element): boolean {
  const selected = document.createRange();
  selected.selectNodeContents(pill);
  if (range.compareBoundaryPoints(Range.START_TO_START, selected) > 0) {
    selected.setStart(range.startContainer, range.startOffset);
  }
  if (range.compareBoundaryPoints(Range.END_TO_END, selected) < 0) {
    selected.setEnd(range.endContainer, range.endOffset);
  }
  const content = selected.cloneContents();
  return content.textContent !== "" || content.querySelector("svg") !== null;
}
