import { expect } from "@playwright/test";

/** The composer's text. The editor lays out one paragraph per line. */
export function readComposerText(composer) {
  return composer.evaluate((editor) =>
    Array.from(editor.children, (line) => line.textContent ?? "").join("\n"),
  );
}

/** The composer holds exactly `text`. */
export async function expectComposerText(composer, text, { timeout = 5_000, message } = {}) {
  await expect.poll(() => readComposerText(composer), { timeout, message }).toBe(text);
}
