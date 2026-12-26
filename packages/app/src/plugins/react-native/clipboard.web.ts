export async function copyText(text: string): Promise<void> {
  if (typeof navigator.clipboard?.writeText === "function") {
    // A denied write is a real failure; only a missing API falls back.
    await navigator.clipboard.writeText(text);
    return;
  }

  // Plain HTTP hosts do not expose the Clipboard API. A user click can still
  // copy the selection through the browser's legacy copy command.
  const previousFocus = document.activeElement;
  const selection = document.getSelection();
  const ranges: Range[] = [];
  if (selection) {
    for (let index = 0; index < selection.rangeCount; index += 1) {
      ranges.push(selection.getRangeAt(index).cloneRange());
    }
  }

  const field = document.createElement("textarea");
  field.value = text;
  field.readOnly = true;
  field.tabIndex = -1;
  Object.assign(field.style, { position: "fixed", top: "0", left: "0", opacity: "0" });
  document.body.append(field);

  try {
    field.focus({ preventScroll: true });
    field.select();
    // A false return means the command did not copy the text.
    if (!document.execCommand?.("copy")) {
      throw new Error("Clipboard copy is unavailable in this browser");
    }
  } finally {
    field.remove();
    if (previousFocus instanceof HTMLElement) {
      previousFocus.focus({ preventScroll: true });
    }
    if (selection && ranges.length > 0) {
      selection.removeAllRanges();
      for (const range of ranges) {
        selection.addRange(range);
      }
    }
  }
}
