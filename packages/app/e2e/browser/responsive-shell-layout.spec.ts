import { buildHostWorkspaceRoute } from "@/utils/host-routes";
import type { Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import {
  composerLocator,
  expectComposerDraft,
  expectComposerVisible,
} from "../support/helpers/composer";
import { clickNewChat, gotoWorkspace } from "../support/helpers/launcher";
import { seedWorkspace } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import {
  ensureExplorerSidebar,
  waitForWorkspaceTabsVisible,
} from "../support/helpers/workspace-tabs";

interface ShellFrameSample {
  viewportWidth: number;
  leadingPosition: string | null;
  leadingWidth: number;
  mainWidth: number;
  explorerWidth: number;
  desktopTabRailVisible: boolean;
}

async function startFrameGeometryRecorder(page: Page): Promise<void> {
  await page.evaluate(() => {
    const samples: ShellFrameSample[] = [];
    let active = true;
    const isElementVisible = (element: HTMLElement | null): boolean => {
      if (!element) return false;
      const style = getComputedStyle(element);
      if (style.display === "none") return false;
      const rect = element.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    const roundedWidth = (element: HTMLElement | null): number =>
      Math.round(element?.getBoundingClientRect().width ?? 0);
    const capture = () => {
      const leadingSlot = document.querySelector<HTMLElement>(
        '[data-testid="leading-region-slot"]',
      );
      const mainPane = document.querySelector<HTMLElement>('[data-testid="workspace-pane-main"]');
      const explorer = document.querySelector<HTMLElement>(
        '[data-testid="workspace-explorer-sidebar"]',
      );
      const tabRail =
        mainPane?.querySelector<HTMLElement>('[data-testid="workspace-tabs-row"]') ?? null;
      const leadingPosition = leadingSlot ? getComputedStyle(leadingSlot).position : null;

      samples.push({
        viewportWidth: window.innerWidth,
        leadingPosition,
        leadingWidth: leadingPosition === "relative" ? roundedWidth(leadingSlot) : 0,
        mainWidth: roundedWidth(mainPane),
        explorerWidth: Math.max(0, roundedWidth(explorer)),
        desktopTabRailVisible: isElementVisible(tabRail),
      });
      if (active) {
        requestAnimationFrame(capture);
      }
    };
    const host = window as unknown as {
      __paseoShellRecorder?: { stop: () => ShellFrameSample[] };
    };
    host.__paseoShellRecorder = {
      stop: () => {
        active = false;
        return samples;
      },
    };
    requestAnimationFrame(capture);
  });
}

async function stopFrameGeometryRecorder(page: Page): Promise<ShellFrameSample[]> {
  return page.evaluate(() => {
    const host = window as unknown as {
      __paseoShellRecorder?: { stop: () => ShellFrameSample[] };
    };
    return host.__paseoShellRecorder?.stop() ?? [];
  });
}

async function waitAnimationFrames(page: Page, count = 6): Promise<void> {
  await page.evaluate(
    (frames) =>
      new Promise<void>((resolve) => {
        let remaining = frames;
        const tick = () => {
          remaining -= 1;
          if (remaining <= 0) {
            resolve();
            return;
          }
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
    count,
  );
}

test.describe("Single-frame responsive shell layout", () => {
  test("800px portrait Explorer toggle lands directly at 320px without narrow jump or tab-rail ping-pong (#9465)", async ({
    page,
  }) => {
    const workspace = await seedWorkspace({ repoPrefix: "responsive-explorer-800-" });
    try {
      await page.setViewportSize({ width: 800, height: 1280 });
      await page.goto(buildHostWorkspaceRoute(getServerId(), workspace.workspaceId));
      await expect(page.getByTestId("wide-shell")).toBeVisible({ timeout: 30_000 });
      await expect(page.getByTestId("workspace-pane-main")).toBeVisible({ timeout: 30_000 });
      await expect(page.getByTestId("leading-region-slot")).toBeVisible();

      // Confirm initial settled portrait state: Left docked 320px, Main 480px, Explorer closed.
      await expect
        .poll(async () =>
          Math.round((await page.getByTestId("leading-region-slot").boundingBox())?.width ?? 0),
        )
        .toBe(320);
      await expect
        .poll(async () =>
          Math.round((await page.getByTestId("workspace-pane-main").boundingBox())?.width ?? 0),
        )
        .toBe(480);

      await startFrameGeometryRecorder(page);
      await page.getByRole("button", { name: "Open Explorer sidebar" }).click();
      await expect(
        page.getByTestId("workspace-explorer-sidebar").filter({ visible: true }),
      ).toBeVisible();
      await waitAnimationFrames(page, 10);
      const samples = await stopFrameGeometryRecorder(page);

      const openedSamples = samples.filter((sample) => sample.explorerWidth > 0);
      expect(openedSamples.length).toBeGreaterThan(0);

      for (const sample of samples) {
        // Never both sidebars docked at once in 800px portrait.
        expect(sample.leadingWidth > 0 && sample.explorerWidth > 0).toBe(false);
        // Main pane stays 480px throughout — never overshoots >= 500px or mounts desktop tab rail.
        expect(sample.mainWidth).toBe(480);
        expect(sample.desktopTabRailVisible).toBe(false);
      }
      for (const sample of openedSamples) {
        // Explorer lands directly at 320px on its very first painted frame (never 240px).
        expect(sample.explorerWidth).toBe(320);
        expect(sample.leadingPosition).toBe("absolute");
      }
    } finally {
      await workspace.cleanup();
    }
  });

  test("480 <-> 800 <-> 1280px resizes preserve LeftSidebar and composer DOM identity with single-frame geometry", async ({
    page,
  }) => {
    const workspace = await seedWorkspace({ repoPrefix: "responsive-resize-identity-" });
    try {
      await page.setViewportSize({ width: 1280, height: 800 });
      await gotoWorkspace(page, workspace.workspaceId);
      await waitForWorkspaceTabsVisible(page);
      await ensureExplorerSidebar(page);
      await clickNewChat(page);
      await expectComposerVisible(page);

      const draftText = "Phase 3 single-frame persistent draft";
      await composerLocator(page).fill(draftText);
      await expectComposerDraft(page, draftText);

      const originalSidebarFooter = await page
        .getByTestId("sidebar-footer")
        .first()
        .elementHandle();
      const originalComposer = await page
        .getByTestId("message-input-root")
        .filter({ visible: true })
        .first()
        .elementHandle();
      expect(originalSidebarFooter).not.toBeNull();
      expect(originalComposer).not.toBeNull();

      // 1. 1280 -> 800 (wide portrait with Explorer open: Left yields, center 480, Explorer 320)
      await startFrameGeometryRecorder(page);
      await page.setViewportSize({ width: 800, height: 1280 });
      await expect
        .poll(async () =>
          Math.round((await page.getByTestId("workspace-pane-main").boundingBox())?.width ?? 0),
        )
        .toBe(480);
      await waitAnimationFrames(page, 6);
      const portraitSamples = (await stopFrameGeometryRecorder(page)).filter(
        (sample) => sample.viewportWidth === 800,
      );
      expect(portraitSamples.length).toBeGreaterThan(0);
      for (const sample of portraitSamples) {
        expect(sample.leadingPosition).toBe("absolute");
        expect(sample.mainWidth).toBe(480);
        expect(sample.explorerWidth).toBe(320);
        expect(sample.desktopTabRailVisible).toBe(false);
      }

      // 2. 800 -> 480 (cross 600px into compact: both sidebars overlay, center 480)
      await startFrameGeometryRecorder(page);
      await page.setViewportSize({ width: 480, height: 800 });
      await expect(page.getByTestId("compact-shell")).toBeVisible();
      await waitAnimationFrames(page, 6);
      const compactSamples = (await stopFrameGeometryRecorder(page)).filter(
        (sample) => sample.viewportWidth === 480,
      );
      expect(compactSamples.length).toBeGreaterThan(0);
      for (const sample of compactSamples) {
        expect(sample.leadingPosition).toBe("absolute");
        expect(sample.leadingWidth).toBe(0);
        expect(sample.explorerWidth).toBe(0);
        expect(sample.mainWidth).toBe(480);
      }

      // 3. 480 -> 1280 (unfold across 600px: 3-pane 320 / 640 / 320 lands immediately)
      await startFrameGeometryRecorder(page);
      await page.setViewportSize({ width: 1280, height: 800 });
      await expect(page.getByTestId("wide-shell")).toBeVisible();
      await waitAnimationFrames(page, 6);
      const wideSamples = (await stopFrameGeometryRecorder(page)).filter(
        (sample) => sample.viewportWidth === 1280,
      );
      expect(wideSamples.length).toBeGreaterThan(0);
      for (const sample of wideSamples) {
        expect(sample.leadingPosition).toBe("relative");
        expect(sample.leadingWidth).toBe(320);
        expect(sample.mainWidth).toBe(640);
        expect(sample.explorerWidth).toBe(320);
        expect(sample.desktopTabRailVisible).toBe(true);
      }

      // Both LeftSidebar and WorkspaceCenterColumn composer kept exact same DOM nodes & draft text!
      const currentSidebarFooter = await page.getByTestId("sidebar-footer").first().elementHandle();
      const currentComposer = await page
        .getByTestId("message-input-root")
        .filter({ visible: true })
        .first()
        .elementHandle();
      expect(await originalSidebarFooter!.evaluate((a, b) => a === b, currentSidebarFooter)).toBe(
        true,
      );
      expect(await originalComposer!.evaluate((a, b) => a === b, currentComposer)).toBe(true);
      await expectComposerDraft(page, draftText);
    } finally {
      await workspace.cleanup();
    }
  });
});
