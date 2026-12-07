import type { Page } from "@playwright/test";
import { expect, test } from "../../app/e2e/support/fixtures";
import { gotoAppShell } from "../../app/e2e/support/helpers/app";
import { clickNewTerminal } from "../../app/e2e/support/helpers/launcher";
import { seedWorkspace } from "../../app/e2e/support/helpers/seed-client";
import { getServerId } from "../../app/e2e/support/helpers/server-id";
import {
  expectSidebarWorkspaceSelected,
  switchWorkspaceViaSidebar,
} from "../../app/e2e/support/helpers/workspace-ui";
import { waitForWorkspaceTabsVisible } from "../../app/e2e/support/helpers/workspace-tabs";

interface DesktopBridgeWindow extends Window {
  __emitBrowserShortcutInput?: (payload: Record<string, unknown>) => void;
}

async function installDesktopBridgeWithGuestShortcutEmitter(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const listeners = new Map<string, Set<(payload: unknown) => void>>();
    (window as DesktopBridgeWindow).__emitBrowserShortcutInput = (payload) => {
      for (const listener of listeners.get("browser-shortcut-input") ?? []) {
        listener(payload);
      }
    };
    window.paseoDesktop = {
      platform: "darwin",
      events: {
        on: (event: string, handler: (payload: unknown) => void) => {
          let set = listeners.get(event);
          if (!set) {
            set = new Set();
            listeners.set(event, set);
          }
          set.add(handler);
          return () => {
            set?.delete(handler);
          };
        },
      },
      browser: {
        setShortcutPolicy: async () => {},
      },
      invoke: async (command: string) => {
        if (command === "get_desktop_settings") {
          return {
            releaseChannel: "stable",
            daemon: { manageBuiltInDaemon: false, keepRunningAfterQuit: true },
          };
        }
        return null;
      },
    };
  });
}

async function emitGuestShortcutInputs(
  page: Page,
  events: readonly Record<string, unknown>[],
): Promise<void> {
  await page.evaluate((payloads) => {
    const emit = (window as DesktopBridgeWindow).__emitBrowserShortcutInput!;
    for (const payload of payloads) {
      emit(payload);
    }
  }, events);
}

test.describe("Fast MRU workspace switcher on desktop", () => {
  test("switches workspaces with physical Ctrl+Tab from terminal focus and forwarded guest webview events", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const project = await seedWorkspace({
      repoPrefix: "workspace-switcher-desktop-",
      title: "Alpha",
    });
    const serverId = getServerId();

    try {
      const beta = await project.client.createWorkspace({
        source: { kind: "directory", path: project.repoPath },
        title: "Beta",
      });
      const gamma = await project.client.createWorkspace({
        source: { kind: "directory", path: project.repoPath },
        title: "Gamma",
      });
      expect(beta.error).toBeNull();
      expect(gamma.error).toBeNull();

      const alphaId = project.workspaceId;
      const betaId = beta.workspace!.id;
      const gammaId = gamma.workspace!.id;

      await installDesktopBridgeWithGuestShortcutEmitter(page);
      await page.setViewportSize({ width: 1440, height: 960 });
      await gotoAppShell(page);

      for (const workspaceId of [alphaId, betaId, gammaId]) {
        await switchWorkspaceViaSidebar({ page, serverId, workspaceId });
      }

      // Open a real terminal tab inside Gamma and focus xterm's input textarea.
      await waitForWorkspaceTabsVisible(page);
      await clickNewTerminal(page);
      const terminalTextarea = page.locator(".xterm-helper-textarea").first();
      await expect(terminalTextarea).toBeAttached({ timeout: 30_000 });
      await terminalTextarea.focus();

      await test.step("quick Ctrl+Tab from terminal focus flips straight to previous workspace", async () => {
        await page.keyboard.press("Control+Tab");
        await expect(page).toHaveURL(new RegExp(`/workspace/${betaId}$`));
        await expectSidebarWorkspaceSelected({ page, serverId, workspaceId: betaId });
        await expect(page.getByTestId("workspace-switcher-hud")).toHaveCount(0);
      });

      await test.step("holding Control reveals the HUD, cycles to Alpha, and commits on release", async () => {
        await page.keyboard.down("Control");
        await page.keyboard.press("Tab");
        const hud = page.getByTestId("workspace-switcher-hud");
        await expect(hud).toBeVisible();
        await expect(hud.getByTestId("workspace-switcher-footer")).toContainText("Tab");
        await expect(
          hud.getByTestId(`workspace-switcher-row-${serverId}:${gammaId}`),
        ).toHaveAttribute("aria-selected", "true");

        await page.keyboard.press("Tab");
        await expect(
          hud.getByTestId(`workspace-switcher-row-${serverId}:${alphaId}`),
        ).toHaveAttribute("aria-selected", "true");

        await page.keyboard.up("Control");
        await expect(hud).toHaveCount(0);
        await expect(page).toHaveURL(new RegExp(`/workspace/${alphaId}$`));
      });

      await test.step("forwarded guest webview keyDown + keyUp commits and pending Escape cancels", async () => {
        // Pending Escape from guest cancels without switching even if Control keyUp arrives after.
        await emitGuestShortcutInputs(page, [
          {
            browserId: "browser-1",
            key: "Tab",
            code: "Tab",
            alt: false,
            control: true,
            meta: false,
            shift: false,
            repeat: false,
          },
          {
            browserId: "browser-1",
            key: "Escape",
            code: "Escape",
            alt: false,
            control: true,
            meta: false,
            shift: false,
            repeat: false,
          },
          {
            browserId: "browser-1",
            key: "Control",
            code: "ControlLeft",
            alt: false,
            control: false,
            meta: false,
            shift: false,
            phase: "up",
            repeat: false,
          },
        ]);
        await expect(page).toHaveURL(new RegExp(`/workspace/${alphaId}$`));

        // Forwarded guest Ctrl+Tab followed by Control keyUp flips immediately to Beta.
        await emitGuestShortcutInputs(page, [
          {
            browserId: "browser-1",
            key: "Tab",
            code: "Tab",
            alt: false,
            control: true,
            meta: false,
            shift: false,
            repeat: false,
          },
          {
            browserId: "browser-1",
            key: "Control",
            code: "ControlLeft",
            alt: false,
            control: false,
            meta: false,
            shift: false,
            phase: "up",
            repeat: false,
          },
        ]);
        await expect(page).toHaveURL(new RegExp(`/workspace/${betaId}$`));
      });
    } finally {
      await project.cleanup();
    }
  });
});
