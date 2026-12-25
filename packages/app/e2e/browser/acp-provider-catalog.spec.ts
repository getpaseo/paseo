import {
  closeModelPicker,
  openModelPicker,
  seedAgentProfiles,
} from "../support/helpers/agent-profiles";
import { expectComposerVisible, submitMessage } from "../support/helpers/composer";
import { clickNewChat, gotoWorkspace } from "../support/helpers/launcher";
import { seedWorkspace } from "../support/helpers/seed-client";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "../support/fixtures";
import { chooseProviderAction } from "../support/helpers/provider-header";
import { gotoAppShell, openSettings } from "../support/helpers/app";
import { connectDaemonClient } from "../support/helpers/daemon-client-loader";
import { getServerId } from "../support/helpers/server-id";
import {
  expectProviderInstalledInSettings,
  findAcpCatalogProvider,
  installAcpCatalogProvider,
  openAddProvider,
  openProviderDetail,
  openSettingsHost,
  openSettingsHostSection,
  seedSavedSettingsHosts,
} from "../support/helpers/settings";

const ACP_PROVIDER = {
  id: "minimax-code",
  name: "MiniMax Code",
};

interface ProviderCatalogDaemonClient {
  getLastServerInfoMessage(): {
    features?: {
      gooseProvider?: boolean;
      fxProvider?: boolean;
      hopliteProvider?: boolean;
      plugins?: boolean;
    };
  } | null;
  connect(): Promise<void>;
  close(): Promise<void>;
  getDaemonConfig(): Promise<{ config: { providers?: Record<string, unknown> } }>;
  getProvidersSnapshot(): Promise<{ entries: Array<{ provider: string }> }>;
  patchDaemonConfig(config: {
    removeProviders?: string[];
    providers?: Record<
      string,
      { enabled: boolean; command: string[]; env: Record<string, string> }
    >;
  }): Promise<unknown>;
}

test.describe("ACP provider catalog", () => {
  test("adds MiniMax Code from settings", async ({ page }) => {
    const client = await connectDaemonClient<ProviderCatalogDaemonClient>({
      clientIdPrefix: "provider-catalog-e2e",
    });
    try {
      await gotoAppShell(page);
      await openSettings(page);
      await openSettingsHost(page, getServerId());
      await openSettingsHostSection(page, getServerId(), "providers");
      await openAddProvider(page);

      await installAcpCatalogProvider(page, ACP_PROVIDER.name);
      await expectProviderInstalledInSettings(page, ACP_PROVIDER.name);
    } finally {
      await client.patchDaemonConfig({ removeProviders: [ACP_PROVIDER.id] }).catch(() => undefined);
      await client.close().catch(() => undefined);
    }
  });
});

test("adds fx from the catalog with only a config entry", async ({ page }, testInfo) => {
  const client = await connectDaemonClient<ProviderCatalogDaemonClient>({
    clientIdPrefix: "fx-catalog-e2e",
  });
  try {
    expect(client.getLastServerInfoMessage()?.features?.fxProvider).toBe(true);
    await client.patchDaemonConfig({ removeProviders: ["fx"] });
    await gotoAppShell(page);
    await openSettings(page);
    await openSettingsHost(page, getServerId());
    await openSettingsHostSection(page, getServerId(), "providers");
    await openAddProvider(page);

    await findAcpCatalogProvider(page, "fx");
    await page.screenshot({ path: testInfo.outputPath("fx-catalog.png") });
    await installAcpCatalogProvider(page, "fx");
    await expectProviderInstalledInSettings(page, "fx");
    await page.screenshot({ path: testInfo.outputPath("fx-installed.png") });
    expect((await client.getDaemonConfig()).config.providers?.fx).toEqual({ enabled: true });
  } finally {
    await client.patchDaemonConfig({ removeProviders: ["fx"] }).catch(() => undefined);
    await client.close().catch(() => undefined);
  }
});

for (const theme of ["light", "dark"] as const) {
  test(`adds Hoplite from the catalog in ${theme} theme`, async ({ page }, testInfo) => {
    const client = await connectDaemonClient<ProviderCatalogDaemonClient>({
      clientIdPrefix: "hoplite-catalog-e2e",
    });
    try {
      expect(client.getLastServerInfoMessage()?.features?.hopliteProvider).toBe(true);
      await client.patchDaemonConfig({ removeProviders: ["hoplite"] });
      expect(
        (await client.getProvidersSnapshot()).entries.some((entry) => entry.provider === "hoplite"),
      ).toBe(false);
      await page.addInitScript((value) => {
        localStorage.setItem("@paseo:app-settings", JSON.stringify({ theme: value }));
      }, theme);
      await gotoAppShell(page);
      await openSettings(page);
      await openSettingsHost(page, getServerId());
      await openSettingsHostSection(page, getServerId(), "providers");
      await expect(
        page.getByRole("button", { name: "Hoplite provider details", exact: true }),
      ).toHaveCount(0);
      await openAddProvider(page);
      await findAcpCatalogProvider(page, "Hoplite");
      await page.screenshot({ path: testInfo.outputPath(`hoplite-catalog-${theme}.png`) });
      await installAcpCatalogProvider(page, "Hoplite");
      await expectProviderInstalledInSettings(page, "Hoplite");
      await page.screenshot({ path: testInfo.outputPath(`hoplite-installed-${theme}.png`) });
      expect((await client.getDaemonConfig()).config.providers?.hoplite).toEqual({ enabled: true });
      await writeFile(
        testInfo.outputPath(`hoplite-added-${theme}.json`),
        JSON.stringify(await client.getProvidersSnapshot(), null, 2),
      );
      await removeHoplite(page);
      await expect(
        page.getByRole("button", { name: "Hoplite provider details", exact: true }),
      ).toHaveCount(0);
      // The row leaves the list once Remove is confirmed, before the daemon answers.
      await expect
        .poll(async () => (await client.getDaemonConfig()).config.providers?.hoplite)
        .toBeUndefined();
      await expect
        .poll(async () =>
          (await client.getProvidersSnapshot()).entries.some(
            (entry) => entry.provider === "hoplite",
          ),
        )
        .toBe(false);
      await writeFile(
        testInfo.outputPath(`hoplite-removed-${theme}.json`),
        JSON.stringify(await client.getProvidersSnapshot(), null, 2),
      );
      await openAddProvider(page);
      await findAcpCatalogProvider(page, "Hoplite");
      await page.screenshot({ path: testInfo.outputPath(`hoplite-removed-${theme}.png`) });
      await installAcpCatalogProvider(page, "Hoplite");
      await expectProviderInstalledInSettings(page, "Hoplite");
    } finally {
      await client.patchDaemonConfig({ removeProviders: ["hoplite"] }).catch(() => undefined);
      await client.close().catch(() => undefined);
    }
  });
}

async function removeHoplite(page: import("@playwright/test").Page): Promise<void> {
  await openProviderDetail(page, "Hoplite");
  page.once("dialog", (dialog) => {
    void dialog.accept();
  });
  await chooseProviderAction(page, "Remove");
}

test("unsupported host asks for an update without writing Hoplite config", async ({
  page,
  outdatedDaemon,
}, testInfo) => {
  const client = await connectDaemonClient<ProviderCatalogDaemonClient>({
    clientIdPrefix: "hoplite-unsupported",
    port: Number(new URL(`http://${outdatedDaemon.endpoint}`).port),
  });
  try {
    expect(client.getLastServerInfoMessage()?.features?.plugins).toBe(true);
    expect(client.getLastServerInfoMessage()?.features?.hopliteProvider).toBe(false);
    const before = await client.getDaemonConfig();
    await seedSavedSettingsHosts(page, [outdatedDaemon]);
    await page.reload();
    await openSettings(page);
    await openSettingsHost(page, outdatedDaemon.serverId);
    await openSettingsHostSection(page, outdatedDaemon.serverId, "providers");
    await openAddProvider(page);
    await page.getByRole("button", { name: "Add Hoplite", exact: true }).click();
    const errorToast = page.getByTestId("app-toast-message");
    await expect(errorToast).toHaveText("Update the host to add Hoplite.");
    await expect(errorToast).toBeInViewport();
    expect((await client.getDaemonConfig()).config).toEqual(before.config);
    await expect(
      page.getByRole("button", { name: "Hoplite provider details", exact: true }),
    ).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath("hoplite-update-host.png") });
  } finally {
    await client.close();
  }
});

test("model selector excludes Hoplite before opt-in", async ({ page }, testInfo) => {
  const client = await connectDaemonClient<ProviderCatalogDaemonClient>({
    clientIdPrefix: "hoplite-picker",
  });
  const profiles = await seedAgentProfiles([
    { id: "hoplite-picker-anchor", name: "Picker anchor", provider: "mock" },
  ]);
  const workspace = await seedWorkspace({ repoPrefix: "hoplite-picker-" });
  try {
    await client.patchDaemonConfig({ removeProviders: ["hoplite"] });
    await gotoWorkspace(page, workspace.workspaceId);
    await clickNewChat(page);
    await expectComposerVisible(page);
    await openModelPicker(page);
    await expect(page.getByTestId("model-provider-mock")).toBeVisible();
    await expect(page.getByTestId("model-provider-hoplite")).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath("hoplite-model-selector-absent.png") });
    await closeModelPicker(page);
  } finally {
    await workspace.cleanup();
    await profiles.restore();
    await client.close();
  }
});

test("adds bundled goose from the catalog", async ({ page }) => {
  const client = await connectDaemonClient<ProviderCatalogDaemonClient>({
    clientIdPrefix: "goose-catalog-e2e",
  });
  try {
    expect(client.getLastServerInfoMessage()?.features?.gooseProvider).toBe(true);
    await client.patchDaemonConfig({ removeProviders: ["goose"] });
    await gotoAppShell(page);
    await addGooseFromSettings(page, getServerId());
    expect((await client.getDaemonConfig()).config.providers?.goose).toEqual({ enabled: true });
  } finally {
    await client.patchDaemonConfig({ removeProviders: ["goose"] });
    await client.close();
  }
});

test("refreshes Goose models on picker open after a backend changes", async ({ page }) => {
  const client = await connectDaemonClient<ProviderCatalogDaemonClient>({
    clientIdPrefix: "goose-picker-refresh",
  });
  const root = await mkdtemp(join(tmpdir(), "paseo-goose-picker-"));
  const workspace = await seedWorkspace({ repoPrefix: "goose-picker-" });
  const profiles = await seedAgentProfiles([
    { id: "goose-picker-anchor", name: "Picker anchor", provider: "mock" },
  ]);
  const customProviders = join(root, "config", "custom_providers");
  const customFile = join(customProviders, "custom_local.json");
  const writeModel = (model: string) =>
    writeFile(
      customFile,
      JSON.stringify({ display_name: "Local Goose", models: [{ name: model }] }),
    );
  const picker = page.getByTestId("combobox-desktop-container");
  const firstModel = picker.getByTestId("model-row-goose-custom_local/local-first");
  const editedModel = picker.getByTestId("model-row-goose-custom_local/local-revised");
  async function openGooseModels() {
    await openModelPicker(page);
    await picker.getByTestId("model-provider-goose").click();
  }

  try {
    await mkdir(customProviders, { recursive: true });
    await client.patchDaemonConfig({
      providers: {
        goose: {
          enabled: true,
          command: [
            process.execPath,
            resolve(__dirname, "../../../server/src/server/daemon-e2e/goose-fixture.cjs"),
            "--read-custom-provider",
          ],
          env: { GOOSE_PATH_ROOT: root },
        },
      },
    });
    await gotoWorkspace(page, workspace.workspaceId);
    await clickNewChat(page);
    await expectComposerVisible(page);

    await openGooseModels();
    await expect(picker.getByTestId("model-row-goose-openai/gpt-4o")).toBeVisible();
    await expect(firstModel).toHaveCount(0);
    await closeModelPicker(page);

    await writeModel("local-first");
    await openGooseModels();
    await expect(firstModel).toBeVisible();
    await closeModelPicker(page);

    await writeModel("local-revised");
    await openGooseModels();
    await expect(editedModel).toBeVisible();
    await expect(firstModel).toHaveCount(0);
    await closeModelPicker(page);

    await rm(customFile);
    await openGooseModels();
    await expect(editedModel).toHaveCount(0);
    await expect(picker.getByTestId("model-row-goose-openai/gpt-4o")).toBeVisible();
    await closeModelPicker(page);

    await writeModel("local-revised");
    await openGooseModels();
    await editedModel.click();
    await submitMessage(page, "Which model are you running?");
    await expect(page.getByTestId("assistant-message")).toHaveText("custom_local/local-revised");
  } finally {
    await workspace.cleanup();
    await profiles.restore();
    await client.patchDaemonConfig({ removeProviders: ["goose"] });
    await client.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("adds goose through ACP on an older host", async ({ page, outdatedDaemon }) => {
  const client = await connectDaemonClient<ProviderCatalogDaemonClient>({
    clientIdPrefix: "goose-catalog-old-host",
    port: Number(new URL(`http://${outdatedDaemon.endpoint}`).port),
  });
  try {
    expect(client.getLastServerInfoMessage()?.features?.gooseProvider).toBe(false);
    await seedSavedSettingsHosts(page, [outdatedDaemon]);
    await page.reload();
    await addGooseFromSettings(page, outdatedDaemon.serverId);
    expect((await client.getDaemonConfig()).config.providers?.goose).toMatchObject({
      extends: "acp",
      command: ["goose", "acp"],
    });
  } finally {
    await client.close();
  }
});

async function addGooseFromSettings(page: import("@playwright/test").Page, serverId: string) {
  await openSettings(page);
  await openSettingsHost(page, serverId);
  await openSettingsHostSection(page, serverId, "providers");
  await openAddProvider(page);
  await installAcpCatalogProvider(page, "goose");
  await expectProviderInstalledInSettings(page, "goose");
}
