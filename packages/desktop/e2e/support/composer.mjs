import { expect } from "@playwright/test";

/**
 * The composer's text. The editor lays out one paragraph per line, and a pill reads as the source
 * text it stands for.
 */
export function readComposerText(composer) {
  return composer.evaluate((editor) => {
    const tokenSourceOf = (node) => {
      if (!(node instanceof Element)) return null;
      return node.getAttribute("data-token-source");
    };
    const textOf = (node) => {
      const source = tokenSourceOf(node);
      if (source !== null) return source;
      if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
      return Array.from(node.childNodes, textOf).join("");
    };
    return Array.from(editor.children, textOf).join("\n");
  });
}

/** The composer holds exactly `text`. */
export async function expectComposerText(composer, text, { timeout = 5_000, message } = {}) {
  await expect.poll(() => readComposerText(composer), { timeout, message }).toBe(text);
}
