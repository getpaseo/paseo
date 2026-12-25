import { expect, test as base, type Page } from "../fixtures";
import { gotoAppShell, openSettings } from "./app";
import { approveClientPluginsInUi } from "./plugin-execution-approval";
import { withInstalledExampleVariant } from "./plugin-fixture";
import { getServerId } from "./server-id";
import { openProviderDetail, openSettingsHostSection } from "./settings";

const PLUGIN_ID = "provider-installation-settings";
const PROVIDER_ID = "installation-settings";
const INSTANCE_ID = "installation-settings-work";
const INSTANCE_NAME = "Installation settings work";

/**
 * The direct provider example, configurable per instance. It reports the credential source it was
 * launched with as part of its version, so the page shows which configuration its answer came from.
 * An instance that is missing its key launches without one.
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
        schema: z.object({ credentialSource: z.enum(["cli", "api_key"]).default("cli") }),
        fields: [
          {
            type: "select",
            key: "credentialSource",
            label: "Credential source",
            default: "cli",
            options: [
              { value: "cli", label: "CLI login" },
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
      resolveInstance: ({ settings }) => ({
        env: { FIXTURE_CREDENTIAL: String(settings.credentialSource) },
      }),
    },
    installation: {
      async inspect({ launch }) {
        const credential = launch?.env.FIXTURE_CREDENTIAL;
        return { status: "installed", version: credential ? "1.0.0-" + credential : "1.0.0" };
      },
    },
  });
  return () => {};
}
`;

/** A `test` whose host has one instance of a provider that reports its installation. */
export const installationSettingsTest = base.extend<{ providerInstance: void }>({
  providerInstance: [
    async ({ page: _page }, provide) => {
      await withInstalledExampleVariant(
        { example: "provider-direct", id: PLUGIN_ID, serverSource: SERVER_SOURCE },
        async ({ client }) => {
          await client.patchDaemonConfig({
            providers: { [INSTANCE_ID]: { extends: PROVIDER_ID, label: INSTANCE_NAME } },
          });
          try {
            await provide();
          } finally {
            await client.patchDaemonConfig({ removeProviders: [INSTANCE_ID] });
          }
        },
      );
    },
    { auto: true },
  ],
});

export async function openInstanceInstallation(page: Page): Promise<void> {
  await gotoAppShell(page);
  await approveClientPluginsInUi(page, [PLUGIN_ID]);
  await openSettings(page);
  await openSettingsHostSection(page, getServerId(), "providers");
  await openProviderDetail(page, INSTANCE_NAME);
}

/** The Installation section is on screen and reads the answer for this configuration. */
export async function expectInstalledVersion(page: Page, version: string): Promise<void> {
  const shown = page.getByTestId("provider-installation-version");
  await expect(shown).toBeVisible();
  await expect(shown).toHaveText(version);
  await expect(page.getByText("Couldn't check this installation")).toHaveCount(0);
}
