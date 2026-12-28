import { expect, type Page } from "@playwright/test";
import { buildHostWorkspaceRoute } from "@/utils/host-routes";

const ROOT_LAYOUT_SELECTOR = '[data-testid="wide-shell"]';
const ROOT_LAYOUT_MARKER_ATTR = "data-e2e-root-marker";
const ROOT_LAYOUT_MARKER_VALUE = "alive";

/**
 * Delays `window.history.go` calls in the browser so `popstate` arrives
 * after Expo Router's wait window (or exercises late-arrival recovery when > 1000 ms),
 * and records every router URL transition so tests can verify the route never leaves its target.
 */
export async function delayBrowserHistoryGo(page: Page, delayMs: number): Promise<void> {
  await page.addInitScript((initialDelayMs) => {
    const win = window as typeof window & {
      __e2eHistoryGoDelayMs?: number;
      __e2eHistoryGoTimersPending?: number;
      __e2ePopstatesPending?: number;
      __e2eRouteHistory?: string[];
    };
    const currentRoute = () => `${window.location.pathname}${window.location.search}`;
    const recordRoute = (source: string) => {
      (win.__e2eRouteHistory ??= []).push(`${source}:${currentRoute()}`);
    };

    win.__e2eHistoryGoDelayMs = initialDelayMs;
    win.__e2eHistoryGoTimersPending = 0;
    win.__e2ePopstatesPending = 0;
    win.__e2eRouteHistory = [`init:${currentRoute()}`];

    const originalPushState = window.history.pushState.bind(window.history);
    window.history.pushState = function trackedPushState(...args) {
      originalPushState(...args);
      recordRoute("pushState");
    };

    const originalReplaceState = window.history.replaceState.bind(window.history);
    window.history.replaceState = function trackedReplaceState(...args) {
      originalReplaceState(...args);
      recordRoute("replaceState");
    };

    window.addEventListener("popstate", () => {
      // Wait for all synchronous `popstate` listeners in this task (including Expo Router's
      // `createMemoryHistory` handler) to settle; Blink drains microtasks between C++ listeners.
      window.setTimeout(() => {
        win.__e2ePopstatesPending = Math.max(0, (win.__e2ePopstatesPending ?? 0) - 1);
        recordRoute("popstate");
      }, 0);
    });

    const originalGo = window.history.go.bind(window.history);
    window.history.go = function delayedHistoryGo(delta?: number) {
      const delay = win.__e2eHistoryGoDelayMs ?? 0;
      win.__e2eHistoryGoTimersPending = (win.__e2eHistoryGoTimersPending ?? 0) + 1;
      window.setTimeout(() => {
        if (delta && delta !== 0) {
          win.__e2ePopstatesPending = (win.__e2ePopstatesPending ?? 0) + 1;
        }
        try {
          originalGo(delta);
        } finally {
          win.__e2eHistoryGoTimersPending = Math.max(0, (win.__e2eHistoryGoTimersPending ?? 1) - 1);
        }
      }, delay);
    };
  }, delayMs);
}

export async function setBrowserHistoryGoDelay(page: Page, delayMs: number): Promise<void> {
  await page.evaluate((ms) => {
    (window as typeof window & { __e2eHistoryGoDelayMs?: number }).__e2eHistoryGoDelayMs = ms;
  }, delayMs);
}

export async function beginWorkspaceRouteObservation(page: Page): Promise<void> {
  await page.evaluate(() => {
    const win = window as typeof window & { __e2eRouteHistory?: string[] };
    win.__e2eRouteHistory = [`${window.location.pathname}${window.location.search}`];
  });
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
  input: { serverId: string; workspaceId: string },
): Promise<void> {
  const expectedRoute = buildHostWorkspaceRoute(input.serverId, input.workspaceId);

  // Wait for every delayed `history.go` timer and its asynchronous `popstate` to settle.
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const win = window as typeof window & {
            __e2eHistoryGoTimersPending?: number;
            __e2ePopstatesPending?: number;
          };
          return {
            timersPending: win.__e2eHistoryGoTimersPending ?? 0,
            popstatesPending: win.__e2ePopstatesPending ?? 0,
          };
        }),
      { timeout: 10_000 },
    )
    .toEqual({ timersPending: 0, popstatesPending: 0 });

  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );

  const observed = await page.evaluate(() => {
    const win = window as typeof window & { __e2eRouteHistory?: string[] };
    return {
      current: `${window.location.pathname}${window.location.search}`,
      history: [...(win.__e2eRouteHistory ?? [])],
    };
  });
  const firstTargetIndex = observed.history.findIndex((entry) =>
    entry.endsWith(`:${expectedRoute}`),
  );
  expect(firstTargetIndex).toBeGreaterThanOrEqual(0);
  const transitionsAfterArrival = observed.history.slice(firstTargetIndex);
  expect(transitionsAfterArrival).toEqual(
    transitionsAfterArrival.map((entry) => `${entry.split(":")[0]}:${expectedRoute}`),
  );
  expect(observed.current).toBe(expectedRoute);
}
