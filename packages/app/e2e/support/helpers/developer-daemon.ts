import type { Page } from "@playwright/test";

/**
 * Keeps a page off the developer's own daemon on :6767. Every page a test opens needs this before
 * it first navigates.
 */
export async function blockDeveloperDaemon(page: Page): Promise<void> {
  await page.route(/:6767\b/, (route) => route.abort());
  await page.routeWebSocket(/:6767\b/, async (socket) => {
    await socket.close({ code: 1008, reason: "Blocked developer daemon during e2e." });
  });
}
