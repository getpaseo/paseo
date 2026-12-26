import { userEvent } from "vitest/browser";

/**
 * Puts `text` on the clipboard, so that a copy which writes nothing cannot paste what an earlier one
 * left. Browser tests are not permitted to call `navigator.clipboard.writeText`.
 */
export async function seedClipboard(text: string): Promise<void> {
  const seed = (event: ClipboardEvent) => {
    event.stopImmediatePropagation();
    event.preventDefault();
    event.clipboardData!.setData("text/plain", text);
  };
  window.addEventListener("copy", seed, { capture: true, once: true });
  await userEvent.copy();
}
