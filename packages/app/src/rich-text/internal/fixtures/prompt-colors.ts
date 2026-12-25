import type { PromptToken } from "../grammar";

// The colors a sent token shows under the Unistyles test stub. They are written out by kind instead
// of read from the role table, so a wrong role fails the suites that use them.

/** `color` as the DOM reports a computed color. */
export function computed(color: string): string {
  const probe = document.body.appendChild(document.createElement("span"));
  probe.style.color = color;
  const result = getComputedStyle(probe).color;
  probe.remove();
  return result;
}

export function expectedTokenColors(kind: PromptToken["kind"]): { color: string; fill: string } {
  if (kind === "file") {
    return { color: computed("#111111"), fill: computed("rgba(0, 0, 0, 0.06)") };
  }
  return { color: computed("#20744A"), fill: computed("rgba(32, 116, 74, 0.12)") };
}
