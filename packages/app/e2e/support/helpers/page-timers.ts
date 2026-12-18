import type { Page } from "@playwright/test";

/**
 * Stops the page's timers until the returned release runs. A file's autosave waits on a timer, so
 * while they are held only an explicit save or a change on disk reaches the file.
 */
export async function holdPageTimers(page: Page): Promise<() => Promise<void>> {
  const now = Date.now();
  await page.clock.install({ time: now });
  await page.clock.pauseAt(now + 1_000);
  return () => page.clock.resume();
}
