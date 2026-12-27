import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { createPromptLanguage, PromptText } from "@/rich-text";

const PROMPT = createPromptLanguage({
  atStart: [{ name: "review", kind: "skill" }],
  inline: [{ name: "review", kind: "skill" }],
});

const mounted = new Set<() => void>();

/** A transcript row whose message text is a real `PromptText`, as a sent prompt draws it. */
export function mountPromptRow(
  parent: HTMLElement,
  input: { messageId: string; rowId: string; source: string },
): { row: HTMLElement; unmount(): void } {
  const row = parent.appendChild(document.createElement("div"));
  row.dataset.messageId = input.messageId;
  row.dataset.historyRowId = input.rowId;
  const root = createRoot(row);
  act(() => root.render(createElement(PromptText, { source: input.source, prompt: PROMPT })));
  const unmount = () => {
    if (!mounted.delete(unmount)) return;
    act(() => root.unmount());
    row.remove();
  };
  mounted.add(unmount);
  return { row, unmount };
}

export function unmountPromptRows(): void {
  for (const unmount of mounted) unmount();
}

export function pillsIn(element: Element): HTMLElement[] {
  return Array.from(element.querySelectorAll<HTMLElement>('[data-testid="prompt-token-pill"]'));
}

/** Whether `range` takes in `element` and nothing around it. */
export function selectsExactly(range: Range, element: Element): boolean {
  const whole = document.createRange();
  whole.selectNode(element);
  return (
    range.compareBoundaryPoints(Range.START_TO_START, whole) === 0 &&
    range.compareBoundaryPoints(Range.END_TO_END, whole) === 0
  );
}
