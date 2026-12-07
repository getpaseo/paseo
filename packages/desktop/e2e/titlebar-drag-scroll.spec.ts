import { writeFileSync } from "node:fs";
import path from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../../app/e2e/support/fixtures";
import { openSettings } from "../../app/e2e/support/helpers/app";
import { openFileExplorer } from "../../app/e2e/support/helpers/file-explorer";
import { gotoWorkspace } from "../../app/e2e/support/helpers/launcher";
import { seedWorkspace } from "../../app/e2e/support/helpers/seed-client";
import { openChangesPanel } from "../../app/e2e/support/helpers/workspace-tabs";

async function installDesktopChromeHost(
  page: Page,
  mode: "native-mac" | "custom-windows",
): Promise<void> {
  await page.addInitScript((windowChromeMode) => {
    Object.assign(window, {
      paseoDesktop: {
        platform: windowChromeMode === "native-mac" ? "darwin" : "win32",
        windowChromeMode,
        invoke: async (command: string) => {
          if (command === "get_desktop_settings") {
            return {
              releaseChannel: "stable",
              daemon: { manageBuiltInDaemon: true, keepRunningAfterQuit: true },
            };
          }
          return null;
        },
        events: { on: async () => () => undefined },
        getPendingOpenProject: async () => null,
        window: {
          getCurrentWindow: () => ({
            isFullscreen: async () => false,
            isMaximized: async () => false,
            onResized: async () => () => undefined,
          }),
        },
      },
    });
  }, mode);
}

/**
 * Electron does not clip app-region rects to scroll viewports or 1x1 overflow-hidden
 * parking containers, so any element with `-webkit-app-region: no-drag` outside a drag
 * surface or overlay can subtract from the titlebar.
 */
async function expectNoWindowRegions(root: Locator): Promise<void> {
  await expect(root).toBeVisible({ timeout: 30_000 });
  const regions = await root.evaluate((container) =>
    [container, ...container.querySelectorAll<HTMLElement>("*")]
      .map((node) => getComputedStyle(node).getPropertyValue("-webkit-app-region"))
      .filter((region) => region !== "none"),
  );
  expect(regions).toEqual([]);
}

async function expectHasDragRegionOver(page: Page, anchor: Locator): Promise<void> {
  await expect(anchor).toBeVisible({ timeout: 30_000 });
  const hasDrag = await anchor.evaluate((target) => {
    const targetRect = target.getBoundingClientRect();
    const targetY = targetRect.top + targetRect.height / 2;
    return [...document.querySelectorAll<HTMLElement>("[data-window-drag-region]")].some((node) => {
      if (getComputedStyle(node).getPropertyValue("-webkit-app-region") !== "drag") return false;
      const rect = node.getBoundingClientRect();
      return (
        rect.width > 0 &&
        rect.height > 0 &&
        rect.top <= targetY &&
        rect.bottom >= targetY &&
        rect.left <= targetRect.right &&
        rect.right >= targetRect.left
      );
    });
  });
  expect(hasDrag).toBe(true);
}

function measureParkedBrowserAppRegions(): string[] {
  const host = document.createElement("div");
  host.id = "paseo-browser-resident-webviews-test";
  host.style.cssText =
    "position:fixed;left:0;top:0;width:100vw;height:100vh;pointer-events:none;z-index:0";
  const surface = document.createElement("div");
  surface.setAttribute("data-paseo-browser-surface", "test-browser");
  surface.setAttribute("aria-hidden", "true");
  surface.setAttribute("inert", "");
  surface.setAttribute("tabindex", "-1");
  surface.style.cssText =
    "position:fixed;left:0;top:0;width:1px;height:1px;overflow:hidden;pointer-events:none";
  const guest = document.createElement("div");
  guest.setAttribute("data-paseo-browser-id", "test-browser");
  guest.style.cssText = "position:absolute;left:0;top:0;width:1280px;height:800px";
  surface.appendChild(guest);
  host.appendChild(surface);
  document.body.appendChild(host);
  try {
    return [surface, guest]
      .map((node) => getComputedStyle(node).getPropertyValue("-webkit-app-region"))
      .filter((region) => region !== "none");
  } finally {
    host.remove();
  }
}

test("scrolled panes, settings, and parked browser surfaces emit no window regions while titlebar controls stay clickable", async ({
  page,
}) => {
  const workspace = await seedWorkspace({
    repoPrefix: "titlebar-drag-wide-",
    repo: { files: [{ path: "src/index.ts", content: "export const value = 1;\n" }] },
  });
  try {
    writeFileSync(path.join(workspace.repoPath, "changed.txt"), "changed\n");
    await page.setViewportSize({ width: 1280, height: 800 });
    await installDesktopChromeHost(page, "native-mac");
    await gotoWorkspace(page, workspace.workspaceId);

    await test.step("sidebar workspace rows and nav emit no window regions", async () => {
      const list = page
        .getByTestId("sidebar-project-workspace-list-scroll")
        .filter({ visible: true });
      await expect(list.getByRole("button").first()).toBeVisible({ timeout: 30_000 });
      await expectNoWindowRegions(list.first());
    });

    await test.step("Files tree, filter results, and Changes diff emit no window regions", async () => {
      await openFileExplorer(page);
      await expectNoWindowRegions(
        page.getByTestId("file-explorer-tree-scroll").filter({ visible: true }).first(),
      );
      await page.getByPlaceholder("Search files").filter({ visible: true }).first().fill("index");
      const results = page.getByTestId("file-filter-results").filter({ visible: true }).first();
      await expect(results.getByText("index.ts", { exact: true })).toBeVisible({ timeout: 30_000 });
      await expectNoWindowRegions(results);

      await openChangesPanel(page);
      await expectNoWindowRegions(
        page.getByTestId("git-diff-scroll").filter({ visible: true }).first(),
      );
    });

    await test.step("parked resident browser surface emits no window regions even with tabindex=-1", async () => {
      const parkedRegions = await page.evaluate(measureParkedBrowserAppRegions);
      expect(parkedRegions).toEqual([]);
    });

    await test.step("wide titlebar drag regions and header controls keep their regions", async () => {
      await expectHasDragRegionOver(page, page.getByTestId("workspace-header-title").first());
      await expect(page.getByRole("button", { name: "Close menu", exact: true })).toHaveCSS(
        "-webkit-app-region",
        "no-drag",
      );
      await expect(page.getByTestId("workspace-header-menu-trigger")).toHaveCSS(
        "-webkit-app-region",
        "no-drag",
      );
      await expect(page.getByTestId("workspace-explorer-toggle")).toHaveCSS(
        "-webkit-app-region",
        "no-drag",
      );
    });

    await test.step("Settings scroll body emits no window regions", async () => {
      await openSettings(page);
      await expectNoWindowRegions(page.getByTestId("settings-sidebar-scroll-body"));
    });
  } finally {
    await workspace.cleanup();
  }
});

test("narrow desktop layout keeps the compact workspace header draggable and controls clickable", async ({
  page,
}) => {
  const workspace = await seedWorkspace({ repoPrefix: "titlebar-drag-compact-" });
  try {
    await page.setViewportSize({ width: 1280, height: 800 });
    await installDesktopChromeHost(page, "custom-windows");
    await gotoWorkspace(page, workspace.workspaceId);
    await page.setViewportSize({ width: 560, height: 800 });

    const title = page.getByTestId("workspace-header-title").filter({ visible: true }).first();
    await expectHasDragRegionOver(page, title);

    await expect(page.getByRole("button", { name: "Open menu", exact: true })).toHaveCSS(
      "-webkit-app-region",
      "no-drag",
    );
    await expect(page.getByRole("button", { name: "Minimize window", exact: true })).toHaveCSS(
      "-webkit-app-region",
      "no-drag",
    );
    await expect(page.getByRole("button", { name: "Close window", exact: true })).toHaveCSS(
      "-webkit-app-region",
      "no-drag",
    );
  } finally {
    await workspace.cleanup();
  }
});
