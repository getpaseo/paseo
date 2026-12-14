import { expect, type Page } from "@playwright/test";
import { gotoAppShell, openSettings } from "./app";

/**
 * Poses as the desktop app so Settings shows its update controls. The bridge
 * keeps the desktop settings in memory, answers the Nightly confirmation with
 * `confirmNightly`, and records the channel each update check asked for.
 */
export async function openDesktopUpdateSettings(
  page: Page,
  {
    confirmNightly = true,
    releaseChannel = "stable",
    theme = "dark",
  }: { confirmNightly?: boolean; releaseChannel?: string; theme?: string } = {},
): Promise<void> {
  const serverId = process.env.E2E_SERVER_ID;
  if (!serverId) {
    throw new Error("E2E_SERVER_ID is not set");
  }
  await page.addInitScript(
    (input: {
      serverId: string;
      confirmNightly: boolean;
      releaseChannel: string;
      theme: string;
    }) => {
      const stored = JSON.parse(localStorage.getItem("@paseo:app-settings") ?? "{}");
      localStorage.setItem(
        "@paseo:app-settings",
        JSON.stringify({ ...stored, theme: input.theme }),
      );
      const state = {
        settings: {
          releaseChannel: input.releaseChannel,
          updates: { mode: "notify" },
          notifications: { playSound: true },
          daemon: { manageBuiltInDaemon: true, keepRunningAfterQuit: true },
        } as Record<string, unknown>,
        questions: [] as string[],
        checkedChannels: [] as string[],
      };
      (window as unknown as { __desktopUpdates: typeof state }).__desktopUpdates = state;
      const commands: Record<string, (args: Record<string, unknown>) => unknown> = {
        desktop_daemon_status: () => ({
          serverId: input.serverId,
          status: "running",
          listen: null,
          hostname: null,
          pid: null,
          home: "",
          version: null,
          desktopManaged: true,
          error: null,
        }),
        get_desktop_settings: () => state.settings,
        patch_desktop_settings: (patch) => {
          state.settings = { ...state.settings, ...patch };
          return state.settings;
        },
        check_app_update: (args) => {
          state.checkedChannels.push(String(args.releaseChannel));
          return { hasUpdate: false, readyToInstall: false, currentVersion: "0.21.3" };
        },
        desktop_get_runtime_info: () => ({ appVersion: "0.21.3" }),
      };
      commands.start_desktop_daemon = commands.desktop_daemon_status;
      (window as unknown as { paseoDesktop: unknown }).paseoDesktop = {
        platform: "linux",
        invoke: async (command: string, args: Record<string, unknown> = {}) =>
          commands[command]?.(args) ?? null,
        dialog: {
          ask: async (message: string) => {
            state.questions.push(message);
            return input.confirmNightly;
          },
        },
        getPendingOpenProject: async () => null,
        events: { on: async () => () => undefined },
      };
    },
    { serverId, confirmNightly, releaseChannel, theme },
  );
  await gotoAppShell(page);
  await openSettings(page);
  await page.getByRole("button", { name: "About", exact: true }).click();
  await expect(page.getByText("Release channel", { exact: true })).toBeVisible({
    timeout: 30_000,
  });
}

export function releaseChannelRow(page: Page) {
  return page.getByTestId("settings-release-channel");
}

export async function chooseReleaseChannel(page: Page, label: "Stable" | "Nightly") {
  await releaseChannelRow(page).getByRole("button", { name: label, exact: true }).click();
}

export async function nightlyQuestions(page: Page): Promise<string[]> {
  return page.evaluate(
    () =>
      (window as unknown as { __desktopUpdates: { questions: string[] } }).__desktopUpdates
        .questions,
  );
}

export async function storedReleaseChannel(page: Page): Promise<unknown> {
  return page.evaluate(
    () =>
      (window as unknown as { __desktopUpdates: { settings: Record<string, unknown> } })
        .__desktopUpdates.settings.releaseChannel,
  );
}
