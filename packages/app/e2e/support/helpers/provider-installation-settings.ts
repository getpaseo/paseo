import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test as base, type Page } from "../fixtures";
import { gotoAppShell, openSettings } from "./app";
import { approveClientPluginsInUi } from "./plugin-execution-approval";
import {
  copyPluginExample,
  pluginRequirements,
  withInstalledPreparedPlugins,
} from "./plugin-fixture";
import { daemonWsRoutePattern } from "./daemon-port";
import { getServerId } from "./server-id";
import { openProviderDetail, openSettingsHostSection } from "./settings";
import { parseWsJsonFrame } from "./ws-frames";

const PLUGIN_ID = "provider-installation-settings";
const PROVIDER_ID = "installation-settings";
const INSTANCE_ID = "installation-settings-work";
const INSTANCE_NAME = "Installation settings work";
const FAILED_CHECK = "Couldn't check this installation";

/**
 * The direct provider example, configurable per instance. Its version names the credential it was
 * launched with, so the page shows which settings its answer came from.
 */
const SERVER_SOURCE = `import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { createDirectExampleProvider } from "./server/provider";

export default function contribute(server: PluginServerContext) {
  server.registerProvider({
    ...createDirectExampleProvider(),
    id: ${JSON.stringify(PROVIDER_ID)},
    label: "Installation settings",
    command: [process.execPath],
    instance: {
      instanceSettings: {
        schema: z.object({ credentialSource: z.enum(["cli_login", "api_key"]).default("cli_login") }),
        fields: [
          {
            type: "select",
            key: "credentialSource",
            label: "Credential source",
            default: "cli_login",
            options: [
              { value: "cli_login", label: "CLI login" },
              { value: "api_key", label: "API key" },
            ],
          },
          {
            type: "secret",
            key: "apiKey",
            label: "API key",
            required: true,
            visibleWhen: { key: "credentialSource", equals: "api_key" },
          },
        ],
      },
      resolveInstance: ({ settings, secrets }) => ({
        env: {
          FIXTURE_CREDENTIAL:
            settings.credentialSource === "api_key" ? secrets.apiKey ?? "" : "cli-login",
        },
      }),
    },
    installation: {
      async inspect({ launch }) {
        return { status: "installed", version: "1.0.0-" + launch?.env.FIXTURE_CREDENTIAL };
      },
    },
  });
  return () => {};
}
`;

/** A `test` whose host has a provider instance set to an API key it does not have yet. */
export const installationSettingsTest = base.extend<{ instanceWithoutKey: void }>({
  instanceWithoutKey: [
    async ({ page: _page }, provide) => {
      const plugin = await copyPluginExample("provider-direct");
      try {
        await writeFile(
          path.join(plugin.directory, "paseo-plugin.json"),
          JSON.stringify({ id: PLUGIN_ID, requirements: pluginRequirements }),
        );
        await writeFile(path.join(plugin.directory, "index.server.ts"), SERVER_SOURCE);
        await withInstalledPreparedPlugins(
          [{ id: PLUGIN_ID, directory: plugin.directory }],
          async ({ client }) => {
            await client.patchDaemonConfig({
              providers: {
                [INSTANCE_ID]: {
                  extends: PROVIDER_ID,
                  label: INSTANCE_NAME,
                  instanceSettings: { credentialSource: "api_key" },
                },
              },
            });
            try {
              await provide();
            } finally {
              await client.patchDaemonConfig({ removeProviders: [INSTANCE_ID] });
            }
          },
        );
      } finally {
        await plugin.cleanup();
      }
    },
    { auto: true },
  ],
});

export async function openInstanceMissingItsKey(page: Page): Promise<void> {
  await gotoAppShell(page);
  await approveClientPluginsInUi(page, [PLUGIN_ID]);
  await openSettings(page);
  await openSettingsHostSection(page, getServerId(), "providers");
  await openProviderDetail(page, INSTANCE_NAME);
  await expectNeedsKey(page);
}

/** The page asks for the key, and Installation has nothing to say until it has one. */
export async function expectNeedsKey(page: Page): Promise<void> {
  await expect(page.getByTestId("provider-status")).toContainText("Needs API key");
  await expect(page.getByTestId("provider-installation")).toHaveCount(0);
}

export async function expectInstalledVersion(page: Page, version: string): Promise<void> {
  await expect(page.getByTestId("provider-installation-version")).toHaveText(version);
}

export async function clearProviderKey(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Clear API key", exact: true }).click();
}

/** Carries the host's word on which settings and keys a provider now has. */
const PROVIDER_REPORTS = new Set(["providers_snapshot_update", "get_providers_snapshot_response"]);

/**
 * Lets a test make the host slow to report a provider, so everything else the app asks is answered
 * before the app hears what changed. Call before the page loads.
 */
export async function controlProviderReports(page: Page) {
  let held: Array<() => void> | null = null;
  let secretSaved = false;
  let readBackHeld = () => {};
  await page.routeWebSocket(daemonWsRoutePattern(), (browser) => {
    const server = browser.connectToServer();
    browser.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      const envelope = parseWsJsonFrame<{ type?: string; message?: { type?: string } }>(message);
      const type = (envelope?.message ?? envelope)?.type ?? "";
      if (held && PROVIDER_REPORTS.has(type)) {
        held.push(() => browser.send(message));
        if (secretSaved && type === "get_providers_snapshot_response") readBackHeld();
        return;
      }
      if (type === "provider.instance.secrets.set.response") secretSaved = true;
      browser.send(message);
    });
  });
  return {
    hold(): void {
      held = [];
      secretSaved = false;
    },
    /** Resolves once the host has stored a secret and the app's read of the result is waiting. */
    secretReadBackHeld(): Promise<void> {
      return new Promise((resolve) => {
        readBackHeld = resolve;
      });
    },
    release(): void {
      for (const send of held ?? []) send();
      held = null;
    },
  };
}

/**
 * Notes a failed check in Installation the moment it is rendered, however briefly it stays. Call
 * the returned function after each change to learn whether that change showed one.
 */
export async function watchForFailedCheck(page: Page): Promise<() => Promise<void>> {
  await page.evaluate((failure) => {
    const seen = window as unknown as { failedCheckRendered: boolean };
    seen.failedCheckRendered = false;
    new MutationObserver(() => {
      const installation = document.querySelector('[data-testid="provider-installation"]');
      if (installation?.textContent?.includes(failure)) seen.failedCheckRendered = true;
    }).observe(document.body, { subtree: true, childList: true, characterData: true });
  }, FAILED_CHECK);
  return async () => {
    const shown = await page.evaluate(
      () => (window as unknown as { failedCheckRendered: boolean }).failedCheckRendered,
    );
    expect(shown, "Installation showed a failed check").toBe(false);
  };
}
