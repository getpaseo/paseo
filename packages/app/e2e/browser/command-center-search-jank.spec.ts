import { join } from "node:path";
import { expect, type Locator, type Page } from "@playwright/test";
import { test } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { createIdleAgent, createMockIdleAgent } from "../support/helpers/archive-tab";
import {
  openCommandCenter,
  selectCommandCenterTab,
  switchThemeViaCommandCenter,
} from "../support/helpers/command-center";
import { daemonWsRoutePattern } from "../support/helpers/daemon-port";
import { seedWorkspace, type SeededWorkspace } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import { parseWsJsonFrame } from "../support/helpers/ws-frames";

const QA_SCREENSHOT_DIR = process.env.CC_QA_SCREENSHOT_DIR;
const MOBILE_VIEWPORT = { width: 390, height: 844 };
const DESKTOP_VIEWPORT = { width: 1280, height: 800 };

const THEMES = [
  { slug: "dark", query: "dark", label: "Dark" },
  { slug: "light", query: "light", label: "Light" },
  { slug: "pure-black", query: "pure black", label: "Pure black" },
] as const;

type WebSocketMessage = string | Buffer;

function parseSessionMessage(message: WebSocketMessage): Record<string, unknown> | null {
  const envelope = parseWsJsonFrame<{ type?: unknown; message?: unknown }>(message);
  if (!envelope) return null;
  return envelope.type === "session" && envelope.message && typeof envelope.message === "object"
    ? (envelope.message as Record<string, unknown>)
    : null;
}

async function holdArchivedSearchResponses(page: Page) {
  let holding = false;
  const queriedRequestIds = new Set<string>();
  const pending: Array<() => void> = [];
  await page.routeWebSocket(daemonWsRoutePattern(), (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => {
      const sessionMessage = parseSessionMessage(message);
      if (
        holding &&
        sessionMessage?.type === "workspace.archive.list.request" &&
        typeof sessionMessage.query === "string" &&
        sessionMessage.query.length > 0 &&
        typeof sessionMessage.requestId === "string"
      ) {
        queriedRequestIds.add(sessionMessage.requestId);
      }
      server.send(message);
    });
    server.onMessage((message) => {
      const sessionMessage = parseSessionMessage(message);
      const payload = sessionMessage?.payload as { requestId?: unknown } | undefined;
      if (
        holding &&
        sessionMessage?.type === "workspace.archive.list.response" &&
        typeof payload?.requestId === "string" &&
        queriedRequestIds.has(payload.requestId)
      ) {
        pending.push(() => ws.send(message));
      } else {
        ws.send(message);
      }
    });
  });
  return {
    hold() {
      holding = true;
    },
    async release() {
      await expect.poll(() => pending.length).toBeGreaterThan(0);
      holding = false;
      for (const send of pending.splice(0)) send();
    },
  };
}

async function capture(page: Page, filename: string) {
  if (!QA_SCREENSHOT_DIR) return;
  await page.screenshot({ path: join(QA_SCREENSHOT_DIR, filename) });
}

async function openPhoneCommandCenter(page: Page): Promise<Locator> {
  await page.getByRole("button", { name: "Open menu", exact: true }).click();
  await expect(page.getByTestId("sidebar-search")).toBeVisible();
  return openCommandCenter(page);
}

test.describe("Command Center search jank-free QA", () => {
  test.describe.configure({ timeout: 180_000 });
  test.use({ viewport: DESKTOP_VIEWPORT, deviceScaleFactor: 2 });

  test("renders warm hits immediately, shows Searching archived without No matches, and appends deep hits with 0px shift", async ({
    page,
  }) => {
    const seeded: SeededWorkspace[] = [];
    try {
      const active = await seedWorkspace({
        repoPrefix: "cc-qa-active-",
        title: "Billing dashboard",
      });
      seeded.push(active);

      const secondActive = await seedWorkspace({
        repoPrefix: "cc-qa-onboarding-",
        title: "Onboarding flow",
      });
      seeded.push(secondActive);

      const warmArchived = await seedWorkspace({
        repoPrefix: "cc-qa-warm-",
        title: "Billing cleanup",
      });
      seeded.push(warmArchived);
      await createIdleAgent(warmArchived.client, {
        cwd: warmArchived.repoPath,
        workspaceId: warmArchived.workspaceId,
        title: "Clean up old plans",
      });

      // Only the oldest agent matches "billing", and 50 newer ones push it out of the row the
      // host's archive head carries. The head is cut, so only the host's search finds it.
      const deepArchived = await seedWorkspace({
        repoPrefix: "cc-qa-deep-",
        title: "Ledger sync",
      });
      seeded.push(deepArchived);
      const deep = { cwd: deepArchived.repoPath, workspaceId: deepArchived.workspaceId };
      await createIdleAgent(deepArchived.client, { ...deep, title: "Audit billing ledger" });
      await Promise.all(
        Array.from({ length: 50 }, (_, index) =>
          createMockIdleAgent(deepArchived.client, { ...deep, title: `Weekly totals ${index}` }),
        ),
      );

      // Archive deep first, warm second so warm is most recently archived.
      expect(
        (await deepArchived.client.archiveWorkspace(deepArchived.workspaceId)).error,
      ).toBeNull();
      expect(
        (await warmArchived.client.archiveWorkspace(warmArchived.workspaceId)).error,
      ).toBeNull();

      const archiveGate = await holdArchivedSearchResponses(page);
      await gotoAppShell(page);

      const serverId = getServerId();
      const activeTestId = `command-center-workspace-${serverId}:${active.workspaceId}`;
      const warmTestId = `command-center-workspace-${serverId}:${warmArchived.workspaceId}`;
      const deepTestId = `command-center-workspace-${serverId}:${deepArchived.workspaceId}`;

      for (const theme of THEMES) {
        await page.setViewportSize(DESKTOP_VIEWPORT);
        await switchThemeViaCommandCenter(page, theme.query, theme.label);

        // Desktop flow
        const desktopPanel = await openCommandCenter(page);
        await selectCommandCenterTab(desktopPanel, "Workspaces");
        await expect(desktopPanel.getByTestId(activeTestId)).toBeVisible({ timeout: 30_000 });
        // Give the archive head a moment to settle on open before typing.
        await page.waitForTimeout(300);

        archiveGate.hold();
        await desktopPanel.getByTestId("command-center-input").fill("billing");

        const desktopActiveRow = desktopPanel.getByTestId(activeTestId);
        const desktopWarmRow = desktopPanel.getByTestId(warmTestId);
        await expect(desktopActiveRow).toBeVisible();
        await expect(desktopWarmRow).toBeVisible();
        await expect(desktopPanel.getByTestId("command-center-file-search-loading")).toBeVisible();
        await expect(desktopPanel.getByTestId("command-center-searching-footer")).toHaveText(
          "Searching archived…",
        );
        await expect(desktopPanel.getByTestId("command-center-empty")).toHaveCount(0);

        const activeTopBefore = (await desktopActiveRow.boundingBox())!.y;
        const warmTopBefore = (await desktopWarmRow.boundingBox())!.y;
        await capture(page, `desktop-${theme.slug}-in-flight.png`);

        await archiveGate.release();
        const desktopDeepRow = desktopPanel.getByTestId(deepTestId);
        await expect(desktopDeepRow).toBeVisible({ timeout: 15_000 });
        await expect(desktopPanel.getByTestId("command-center-searching-footer")).toHaveCount(0);
        await expect(desktopPanel.getByTestId("command-center-file-search-loading")).toHaveCount(0);

        expect((await desktopActiveRow.boundingBox())!.y).toBe(activeTopBefore);
        expect((await desktopWarmRow.boundingBox())!.y).toBe(warmTopBefore);
        expect((await desktopDeepRow.boundingBox())!.y).toBeGreaterThan(warmTopBefore);
        await capture(page, `desktop-${theme.slug}-settled.png`);

        await page.keyboard.press("Escape");
        await expect(desktopPanel).not.toBeVisible();

        // Mobile web compact flow (responsive modal dialog at 390x844)
        await page.setViewportSize(MOBILE_VIEWPORT);
        const mobilePanel = await openPhoneCommandCenter(page);
        await selectCommandCenterTab(mobilePanel, "Workspaces");
        await expect(mobilePanel.getByTestId(activeTestId)).toBeVisible({ timeout: 30_000 });
        await page.waitForTimeout(300);

        archiveGate.hold();
        await mobilePanel.getByTestId("command-center-input").fill("billing");

        const mobileActiveRow = mobilePanel.getByTestId(activeTestId);
        const mobileWarmRow = mobilePanel.getByTestId(warmTestId);
        await expect(mobileActiveRow).toBeVisible();
        await expect(mobileWarmRow).toBeVisible();
        await expect(mobilePanel.getByTestId("command-center-file-search-loading")).toBeVisible();
        await expect(mobilePanel.getByTestId("command-center-searching-footer")).toHaveText(
          "Searching archived…",
        );
        await expect(mobilePanel.getByTestId("command-center-empty")).toHaveCount(0);

        const mobileActiveYBefore = (await mobileActiveRow.boundingBox())!.y;
        const mobileWarmYBefore = (await mobileWarmRow.boundingBox())!.y;
        await capture(page, `mobile-${theme.slug}-in-flight.png`);

        await archiveGate.release();
        const mobileDeepRow = mobilePanel.getByTestId(deepTestId);
        await expect(mobileDeepRow).toBeVisible({ timeout: 15_000 });
        await expect(mobilePanel.getByTestId("command-center-searching-footer")).toHaveCount(0);
        await expect(mobilePanel.getByTestId("command-center-file-search-loading")).toHaveCount(0);

        expect((await mobileActiveRow.boundingBox())!.y).toBe(mobileActiveYBefore);
        expect((await mobileWarmRow.boundingBox())!.y).toBe(mobileWarmYBefore);
        expect((await mobileDeepRow.boundingBox())!.y).toBeGreaterThan(mobileWarmYBefore);
        await capture(page, `mobile-${theme.slug}-settled.png`);

        await page.keyboard.press("Escape");
        await expect(mobilePanel).not.toBeVisible();
        // Close mobile sidebar before next desktop iteration.
        await page.getByRole("button", { name: "Close sidebar", exact: true }).click();
      }
    } finally {
      for (const workspace of seeded) {
        await workspace.cleanup();
      }
    }
  });
});
