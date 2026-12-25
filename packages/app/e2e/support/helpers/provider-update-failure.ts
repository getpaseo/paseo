import type { DaemonClient as InternalDaemonClient } from "@getpaseo/client/internal/daemon-client";
import { expect, test as base, type Page } from "../fixtures";
import { gotoAppShell, openSettings } from "./app";
import { approveClientPluginsInUi } from "./plugin-execution-approval";
import { withInstalledExampleVariant } from "./plugin-fixture";
import { getServerId } from "./server-id";
import { leaveProviderDetail, openSettingsHostSection } from "./settings";

const PLUGIN_ID = "provider-update-failure";
const PROVIDER_ID = "update-failure";
const PROVIDER_NAME = "Update failure";
const FAILURE = "The updater could not write to the install directory";

/** The direct provider example with an installation whose updater always fails. */
const SERVER_SOURCE = `import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createDirectExampleProvider } from "./server/provider";

export default function contribute(server: PluginServerContext) {
  server.registerProvider({
    ...createDirectExampleProvider(),
    id: ${JSON.stringify(PROVIDER_ID)},
    label: ${JSON.stringify(PROVIDER_NAME)},
    installation: {
      async inspect() {
        return { status: "installed", version: "1.0.0" };
      },
      async update({ report }) {
        report({ type: "stderr", text: "EACCES\\n" });
        return { status: "failed", message: ${JSON.stringify(FAILURE)} };
      },
    },
  });
  return () => {};
}
`;

type ObserverClient = Pick<InternalDaemonClient, "inspectProviderInstallation">;

interface ProviderUpdateFailure {
  page: Page;
  /** A second client of the same host. */
  otherClient: ObserverClient;
}

export const updateFailureTest = base.extend<{ providerUpdateFailure: ProviderUpdateFailure }>({
  providerUpdateFailure: async ({ page }, provide) => {
    await withInstalledExampleVariant(
      { example: "provider-direct", id: PLUGIN_ID, serverSource: SERVER_SOURCE },
      async ({ client }) => {
        await provide({ page, otherClient: client });
      },
    );
  },
});

export async function openProviderInstallation(
  page: Page,
  options?: { approvePlugin?: boolean },
): Promise<void> {
  await gotoAppShell(page);
  if (options?.approvePlugin) {
    await approveClientPluginsInUi(page, [PLUGIN_ID]);
  }
  await openSettings(page);
  await openSettingsHostSection(page, getServerId(), "providers");
  await page
    .getByRole("button", { name: `${PROVIDER_NAME} provider details`, exact: true })
    .click();
  await expect(page.getByTestId("provider-installation-version")).toHaveText("1.0.0");
}

export async function runFailingUpdate(page: Page): Promise<void> {
  await page.getByTestId("provider-update-start").click();
  await expect(page.getByTestId("provider-update-status")).toHaveText("Update failed");
  await expect(page.getByTestId("provider-update-message")).toHaveText(FAILURE);
}

export async function refreshProviderDetails(page: Page): Promise<void> {
  await page.getByTestId("provider-refresh").click();
}

export async function backToProviderList(page: Page): Promise<void> {
  await leaveProviderDetail(page);
}

function providerRow(page: Page) {
  return page.getByTestId(`provider-row-${PROVIDER_ID}`);
}

/** The provider's row in the list reports the failed update, with the error dot. */
export async function expectRowReportsUpdateFailure(page: Page): Promise<void> {
  const row = providerRow(page);
  await expect(row).toContainText(FAILURE);
  await expect(row.getByTestId("settings-row-error-dot")).toHaveCount(1);
}

/** The provider's row reads its version and model count again, with no error dot. */
export async function expectRowReadsVersionAndModels(page: Page): Promise<void> {
  const row = providerRow(page);
  await expect(row).toContainText("1.0.0 · 1 model");
  await expect(row).not.toContainText(FAILURE);
  await expect(row.getByTestId("settings-row-error-dot")).toHaveCount(0);
}

export async function refreshFromOtherClient(client: ObserverClient): Promise<void> {
  const result = await client.inspectProviderInstallation(PROVIDER_ID, { refresh: true });
  expect(result.error).toBeNull();
}

export async function expectNoUpdateFailure(page: Page): Promise<void> {
  await expect(page.getByTestId("provider-update-run")).toHaveCount(0);
  await expect(page.getByTestId("provider-installation-version")).toHaveText("1.0.0");
}
