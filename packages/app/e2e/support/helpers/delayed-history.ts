import { expect, type Page } from "@playwright/test";
import { buildHostWorkspaceRoute } from "@/utils/host-routes";

const ROOT_LAYOUT_SELECTOR = '[data-testid="wide-shell"]';
const ROOT_LAYOUT_MARKER_ATTR = "data-e2e-root-marker";
const ROOT_LAYOUT_MARKER_VALUE = "alive";

/**
 * Delays `window.history.go` calls in the browser so `popstate` arrives
 * after Expo Router's wait window (or exercises late-arrival recovery when > 1000 ms).
 */
export async function delayBrowserHistoryGo(page: Page, delayMs: number): Promise<void> {
  await page.addInitScript((initialDelayMs) => {
    const win = window as typeof window & { __e2eHistoryGoDelayMs?: number };
    win.__e2eHistoryGoDelayMs = initialDelayMs;
    const originalGo = window.history.go.bind(window.history);
    window.history.go = function delayedHistoryGo(delta?: number) {
      const delay = win.__e2eHistoryGoDelayMs ?? 0;
      window.setTimeout(() => {
        originalGo(delta);
      }, delay);
    };
  }, delayMs);
}

export async function setBrowserHistoryGoDelay(page: Page, delayMs: number): Promise<void> {
  await page.evaluate((ms) => {
    (window as typeof window & { __e2eHistoryGoDelayMs?: number }).__e2eHistoryGoDelayMs = ms;
  }, delayMs);
}

/**
 * Stamps the currently mounted root-layout shell element so a subsequent check
 * can prove the exact same DOM node survived navigation without remounting.
 */
export async function markRootLayoutNode(page: Page): Promise<void> {
  const rootShell = page.locator(ROOT_LAYOUT_SELECTOR).first();
  await expect(rootShell).toBeVisible({ timeout: 30_000 });
  await page.evaluate(
    ({ selector, attr, value }) => {
      const el = document.querySelector(selector);
      if (!el) {
        throw new Error(`Missing root layout node for selector: ${selector}`);
      }
      el.setAttribute(attr, value);
      (window as typeof window & { __e2eRootLayoutNode?: Element }).__e2eRootLayoutNode = el;
    },
    {
      selector: ROOT_LAYOUT_SELECTOR,
      attr: ROOT_LAYOUT_MARKER_ATTR,
      value: ROOT_LAYOUT_MARKER_VALUE,
    },
  );
}

export async function expectRootLayoutUnbroken(page: Page): Promise<void> {
  const intact = await page.evaluate(
    ({ selector, attr, value }) => {
      const win = window as typeof window & { __e2eRootLayoutNode?: Element };
      const current = document.querySelector(selector);
      const saved = win.__e2eRootLayoutNode;
      return (
        Boolean(saved) &&
        Boolean(current) &&
        saved === current &&
        current?.isConnected === true &&
        current?.getAttribute(attr) === value
      );
    },
    {
      selector: ROOT_LAYOUT_SELECTOR,
      attr: ROOT_LAYOUT_MARKER_ATTR,
      value: ROOT_LAYOUT_MARKER_VALUE,
    },
  );
  expect(intact).toBe(true);
}

export async function expectRouteStaysOnWorkspace(
  page: Page,
  input: { serverId: string; workspaceId: string; observeMs?: number },
): Promise<void> {
  const expectedRoute = buildHostWorkspaceRoute(input.serverId, input.workspaceId);
  const observeMs = input.observeMs ?? 1_500;
  const deadline = Date.now() + observeMs;

  while (Date.now() < deadline) {
    const current = new URL(page.url());
    const route = `${current.pathname}${current.search}`;
    expect(route).toBe(expectedRoute);
    await page.waitForTimeout(100);
  }
}
