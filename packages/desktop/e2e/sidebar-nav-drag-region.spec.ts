import type { Page } from "@playwright/test";
import { test, expect } from "../../app/e2e/support/fixtures";
import { gotoAppShell } from "../../app/e2e/support/helpers/app";

// Windows and Linux draw their window controls top-right, while the desktop sidebar's
// 36pt top bar acts as a window-drag surface (with interactive buttons marked no-drag)
// above the workspace list.
const CUSTOM_CHROME_HOSTS = [
  { platform: "linux", windowChromeMode: "custom-linux" },
  { platform: "win32", windowChromeMode: "custom-windows" },
] as const;

async function installDesktopHost(
  page: Page,
  host: (typeof CUSTOM_CHROME_HOSTS)[number],
): Promise<void> {
  await page.addInitScript((desktopHost) => {
    window.paseoDesktop = {
      ...desktopHost,
      events: { on: () => () => {} },
      invoke: async (command: string) => {
        if (command === "get_desktop_settings") {
          return {
            releaseChannel: "stable",
            daemon: { manageBuiltInDaemon: true, keepRunningAfterQuit: true },
          };
        }
        return null;
      },
    };
  }, host);
}

async function sidebarDragGeometry(page: Page) {
  const listScroll = page
    .locator('[data-testid="sidebar-project-workspace-list-scroll"]:visible')
    .first();
  await expect(listScroll).toBeVisible();
  await expect(page.locator('[data-testid="sidebar-search"]:visible').first()).toBeVisible();
  return listScroll.evaluate((node) => {
    const contentRect = node.getBoundingClientRect();
    const dragRegions = [];
    for (const element of document.querySelectorAll<HTMLElement>("*")) {
      if (getComputedStyle(element).getPropertyValue("-webkit-app-region") !== "drag") continue;
      const rect = element.getBoundingClientRect();
      const overSidebar = rect.left < contentRect.right && rect.right > contentRect.left;
      if (overSidebar && rect.height > 0) dragRegions.push({ top: rect.top, bottom: rect.bottom });
    }
    const buttonAppRegions = ["menu-button", "sidebar-search", "sidebar-global-new-workspace"].map(
      (testID) => {
        const button = document.querySelector<HTMLElement>(`[data-testid="${testID}"]`);
        return button ? getComputedStyle(button).getPropertyValue("-webkit-app-region") : null;
      },
    );
    return { contentTop: contentRect.top, dragRegions, buttonAppRegions };
  });
}

for (const host of CUSTOM_CHROME_HOSTS) {
  test.describe(`Desktop sidebar on ${host.platform}`, () => {
    test.use({ viewport: { width: 1280, height: 480 } });

    test("keeps a window drag bar above the workspace list with non-draggable action buttons", async ({
      page,
    }) => {
      await installDesktopHost(page, host);
      await gotoAppShell(page);

      const geometry = await sidebarDragGeometry(page);
      expect(geometry.dragRegions).not.toEqual([]);
      for (const region of geometry.dragRegions) {
        expect(region.bottom).toBeLessThanOrEqual(geometry.contentTop + 1);
      }
      expect(geometry.buttonAppRegions).toEqual(["no-drag", "no-drag", "no-drag"]);
    });
  });
}
