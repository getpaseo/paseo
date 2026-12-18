import type { Page } from "@playwright/test";

// The dev server serves the Markdown parser as a wasm bundle; the static export as `md4c-<hash>.js`.
const MARKDOWN_PARSER_DOWNLOAD =
  /\/wasm\/md4c\.bundle\?|\/_expo\/static\/js\/web\/md4c-[a-f0-9]+\.js/;

/** Fails any separate download of the Markdown parser, so a render must work without one. */
export async function blockMarkdownParserDownload(page: Page): Promise<void> {
  await page.route(MARKDOWN_PARSER_DOWNLOAD, (route) => route.abort("failed"));
}
