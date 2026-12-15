import { expect, test as base, type Page } from "playwright/test";

export { expect } from "playwright/test";
export type { Locator, Page } from "playwright/test";

/**
 * Waits until the page has hydrated. Server-rendered content shows before that, but it has no
 * click handlers yet, and the router scrolls the window back to the top when it hydrates.
 * Wide layouts show the theme toggle, which keeps a generic label until hydration; compact layouts
 * show the menu button, which stays disabled until then.
 */
export async function waitForHydration(page: Page) {
  await expect(
    page
      .getByRole("button", {
        name: /^(Switch to (light|dark) theme|切换到(浅色|深色)主题|Open navigation menu|打开导航菜单)$/,
      })
      .filter({ visible: true })
      .first(),
  ).toBeEnabled();
}

type ClipboardRecord = Window & { __copied?: string };

/**
 * Records what pages write to the clipboard; call it before navigating. WebKit has no clipboard
 * permission to grant, so the real clipboard cannot be read back.
 */
export async function recordClipboard(page: Page) {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: (text: string) => {
          (window as ClipboardRecord).__copied = text;
          return Promise.resolve();
        },
      },
    });
  });
}

export function copiedText(page: Page) {
  return page.evaluate(() => (window as ClipboardRecord).__copied);
}

export const test = base.extend({
  page: async ({ page, baseURL }, run) => {
    page.on("response", async (response) => {
      if (response.status() < 500 || new URL(response.url()).origin !== new URL(baseURL!).origin)
        return;
      const body = await response.text().catch(() => "<response body unavailable>");
      console.error(
        `Website HTTP ${response.status()} ${response.url()}\n${JSON.stringify(body.slice(0, 4000))}`,
      );
    });
    await run(page);
  },
});
