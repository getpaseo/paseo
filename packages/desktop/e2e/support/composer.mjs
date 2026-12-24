import { expect } from "@playwright/test";
import { installComposerTextReader } from "../../../app/e2e/support/composer-text.mjs";
import { installMarkdownComposerReader } from "../../../app/e2e/support/composer-markdown.mjs";

/** The composer's text, each pill as the source text it stands for. */
export async function readComposerText(composer) {
  await composer.page().evaluate(installMarkdownComposerReader);
  await composer.page().evaluate(installComposerTextReader);
  return composer.evaluate((editor) => window.__readComposerText(editor));
}

/** The composer holds exactly `text`. */
export async function expectComposerText(composer, text, { timeout = 5_000, message } = {}) {
  await expect.poll(() => readComposerText(composer), { timeout, message }).toBe(text);
}
