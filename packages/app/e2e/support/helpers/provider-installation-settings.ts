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
export const FAILED_CHECK = "Couldn't check this installation";
export const CHECKING = "Checking";

/**
 * The direct provider example, configurable per instance. Its installed and available versions name
 * the credential it was launched with, so the page shows which settings each answer came from. No
 * answer depends on the Base URL. With the key `unreachable-key`, the update check fails.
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
        schema: z.object({
          credentialSource: z.enum(["cli_login", "api_key"]).default("cli_login"),
          baseUrl: z.string().optional(),
        }),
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
          { type: "text", key: "baseUrl", label: "Base URL" },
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
      updateUrl: "https://example.test/update",
      async inspect({ launch }) {
        return { status: "installed", version: "1.0.0-" + launch?.env.FIXTURE_CREDENTIAL };
      },
      async checkForUpdates({ launch }) {
        if (launch?.env.FIXTURE_CREDENTIAL === "unreachable-key") throw new Error("Offline");
        return { status: "available", versions: ["2.0.0-" + launch?.env.FIXTURE_CREDENTIAL] };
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

/** Both of Installation's answers, the installed and the available version, are for `credential`. */
export async function expectInstallationFor(page: Page, credential: string): Promise<void> {
  await expect(page.getByTestId("provider-installation-version")).toHaveText(`1.0.0-${credential}`);
  await expect(page.getByTestId("provider-updates-version")).toHaveText(`2.0.0-${credential}`);
}

export async function clearProviderKey(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Clear API key", exact: true }).click();
}

/** Carries the host's word on which settings and keys a provider now has. */
const PROVIDER_REPORTS = new Set(["providers_snapshot_update", "get_providers_snapshot_response"]);

const INSTALLATION_ANSWERS = [
  "provider.installation.inspect.response",
  "provider.installation.check_updates.response",
];

/**
 * Lets a test make the host slow to report a provider, so everything else the app asks is answered
 * before the app hears what changed. Call before the page loads.
 */
export async function controlProviderReports(page: Page) {
  let held: Array<() => void> | null = null;
  let secretSaved = false;
  let readBackHeld = () => {};
  let unanswered = new Set<string>();
  let answered = () => {};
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
      if (unanswered.delete(type) && unanswered.size === 0) answered();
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
    /** Resolves once the host has next sent the app both of Installation's answers. */
    installationAnswered(): Promise<void> {
      unanswered = new Set(INSTALLATION_ANSWERS);
      return new Promise((resolve) => {
        answered = resolve;
      });
    },
    release(): void {
      for (const send of held ?? []) send();
      held = null;
    },
  };
}

/**
 * Records everything Installation renders, however briefly it stays. Each expectation covers what
 * was rendered since the one before it.
 */
export async function watchInstallation(page: Page) {
  await page.evaluate(() => {
    const seen = window as unknown as { paintedInstallation: string[] };
    const read = () =>
      document.querySelector('[data-testid="provider-installation"]')?.textContent ?? "";
    seen.paintedInstallation = [read()];
    new MutationObserver(() => {
      const now = read();
      if (now !== seen.paintedInstallation.at(-1)) seen.paintedInstallation.push(now);
    }).observe(document.body, { subtree: true, childList: true, characterData: true });
  });
  const takePainted = () =>
    page.evaluate(() => {
      const seen = window as unknown as { paintedInstallation: string[] };
      return seen.paintedInstallation
        .splice(0, seen.paintedInstallation.length - 1)
        .concat(seen.paintedInstallation);
    });
  return {
    async expectNeverShowed(...fragments: string[]): Promise<void> {
      const painted = await takePainted();
      for (const fragment of fragments) {
        expect(
          painted.filter((text) => text.includes(fragment)),
          `Installation showed "${fragment}"`,
        ).toEqual([]);
      }
    },
    async expectShowed(fragment: string): Promise<void> {
      const painted = await takePainted();
      expect(painted.join("\n")).toContain(fragment);
    },
    async expectUnchanged(): Promise<void> {
      const painted = await takePainted();
      expect(painted, "Installation changed").toHaveLength(1);
    },
  };
}
