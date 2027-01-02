import { expect, test as base } from "../support/fixtures";
import type { Page, TestInfo } from "@playwright/test";
import {
  startIsolatedHostDaemon,
  type IsolatedHostDaemon,
} from "../support/helpers/isolated-host-daemon";
import { seedSavedSettingsHosts } from "../support/helpers/settings";
import { setTabVisibility } from "../support/helpers/workspace-ui";

const test = base.extend<{ reconnectHost: IsolatedHostDaemon }>({
  reconnectHost: async ({ e2eWorker }, provide) => {
    void e2eWorker;
    const daemon = await startIsolatedHostDaemon("background-reconnect");
    try {
      await provide(daemon);
    } finally {
      await daemon.close();
    }
  },
});

test.describe.configure({ timeout: 120_000 });

async function captureHost({
  page,
  testInfo,
  name,
}: {
  page: Page;
  testInfo: TestInfo;
  name: string;
}): Promise<void> {
  await page.screenshot({ path: testInfo.outputPath(`${name}.png`) });
}

async function refocusConnectedTab(page: Page): Promise<void> {
  await setTabVisibility(page, "visible");
  await expect(page.getByText("Online", { exact: true })).toBeVisible();
}

async function openHostOverview(page: Page, daemon: IsolatedHostDaemon): Promise<void> {
  await page.goto("/");
  await seedSavedSettingsHosts(page, [
    {
      serverId: daemon.serverId,
      label: "Reconnect QA",
      endpoint: `127.0.0.1:${daemon.port}`,
    },
  ]);
  await page.goto(`/settings/hosts/${daemon.serverId}/daemon`);
  await expect(page.getByText("Online", { exact: true })).toBeVisible();
}

async function restartHostWhileHidden(page: Page, daemon: IsolatedHostDaemon): Promise<void> {
  const reconnectedSocket = page.waitForEvent("websocket", {
    timeout: 30_000,
    predicate: (socket) => new URL(socket.url()).port === String(daemon.port),
  });
  await daemon.restart();
  await reconnectedSocket;
  await expect(page.getByText("Online", { exact: true })).toBeVisible({ timeout: 30_000 });
  expect(await page.evaluate(() => document.visibilityState)).toBe("hidden");
}

test("a hidden tab reconnects after daemon restart and stays connected on refocus", async ({
  page,
  reconnectHost,
}, testInfo) => {
  await openHostOverview(page, reconnectHost);
  await captureHost({ page, testInfo, name: "before-hide" });
  await setTabVisibility(page, "hidden");
  await restartHostWhileHidden(page, reconnectHost);
  await captureHost({ page, testInfo, name: "reconnected-while-hidden" });
  await refocusConnectedTab(page);
  await captureHost({ page, testInfo, name: "reconnected-after-refocus" });
});

test("a focused tab reconnects immediately on browser online after reconnect backs off", async ({
  context,
  page,
  reconnectHost,
}) => {
  let blockSockets = false;
  const failedAttemptTimes: number[] = [];
  const activeSockets = new Set<{ close: (opts?: { code?: number; reason?: string }) => void }>();
  let resolveNextSocket: (() => void) | null = null;

  await page.routeWebSocket(
    (url) => url.port === String(reconnectHost.port),
    (ws) => {
      if (blockSockets) {
        failedAttemptTimes.push(Date.now());
        ws.close({ code: 1006, reason: "offline" });
        return;
      }
      const server = ws.connectToServer();
      activeSockets.add(ws);
      ws.onClose(() => {
        activeSockets.delete(ws);
      });
      resolveNextSocket?.();
      resolveNextSocket = null;
      void server;
    },
  );

  await openHostOverview(page, reconnectHost);
  expect(await page.evaluate(() => document.visibilityState)).toBe("visible");

  await page.evaluate(() => {
    const tracker = { count: 0 };
    (
      window as unknown as { __focusVisibilityChanges: { count: number } }
    ).__focusVisibilityChanges = tracker;
    window.addEventListener("focus", () => {
      tracker.count += 1;
    });
    window.addEventListener("blur", () => {
      tracker.count += 1;
    });
    document.addEventListener("visibilitychange", () => {
      tracker.count += 1;
    });
  });

  // Drop the live socket while taking the browser offline until reconnect backs off.
  blockSockets = true;
  await context.setOffline(true);
  for (const socket of activeSockets) {
    socket.close({ code: 1006, reason: "network dropped" });
  }

  await expect.poll(() => failedAttemptTimes.length, { timeout: 25_000 }).toBeGreaterThanOrEqual(3);
  const attemptsBeforeOnline = failedAttemptTimes.length;
  const lastBackoffGapMs =
    failedAttemptTimes[attemptsBeforeOnline - 1]! - failedAttemptTimes[attemptsBeforeOnline - 2]!;
  // Ensure backoff has grown past the immediate-recovery window.
  expect(lastBackoffGapMs).toBeGreaterThanOrEqual(2_500);

  // Allow sockets again and confirm recovery happens immediately upon browser online,
  // well before the backed-off retry timer fires, with zero focus/visibility transitions.
  blockSockets = false;
  const reconnected = new Promise<void>((resolve) => {
    resolveNextSocket = resolve;
  });
  const onlineSentAt = Date.now();
  await context.setOffline(false);
  await reconnected;
  const elapsedMs = Date.now() - onlineSentAt;

  expect(failedAttemptTimes.length).toBe(attemptsBeforeOnline);
  expect(elapsedMs).toBeLessThan(2_500);
  await expect(page.getByText("Online", { exact: true })).toBeVisible({ timeout: 5_000 });
  const focusVisibilityChanges = await page.evaluate(
    () =>
      (window as unknown as { __focusVisibilityChanges: { count: number } })
        .__focusVisibilityChanges.count,
  );
  expect(focusVisibilityChanges).toBe(0);
});
