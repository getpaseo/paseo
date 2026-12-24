import path from "node:path";
import type { Dialog, Locator } from "@playwright/test";
import { expect, test, type Page } from "../support/fixtures";
import { openCompactModelPage, openModelPicker } from "../support/helpers/agent-profiles";
import { gotoAppShell, openSettings } from "../support/helpers/app";
import { expectComposerVisible } from "../support/helpers/composer";
import { openCustomModels, removeCustomModel } from "../support/helpers/custom-models";
import { connectDaemonClient } from "../support/helpers/daemon-client-loader";
import { getE2EDaemonPort } from "../support/helpers/daemon-port";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import { clickNewChat, gotoWorkspace } from "../support/helpers/launcher";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { approveClientPluginsInUi } from "../support/helpers/plugin-execution-approval";
import {
  copyPluginExample,
  withInstalledDirectoryPlugins,
} from "../support/helpers/plugin-fixture";
import {
  answer,
  assertReceiptRetired,
  assertStoredReceiptHoldsOnlyIds,
  authTest,
  blockBrowserActions,
  browserHandoff,
  cancel,
  compact,
  configureIndependentProvider,
  control,
  copyCode,
  copyCommand,
  disconnect,
  expectConnected,
  expectEnvOverride,
  expectEnvOverrideWithoutKey,
  expectLoginOnlyConnected,
  expectProviderNeedsSignIn,
  expectProviderReady,
  expectSignedOut,
  expectUnknownActionSkipped,
  holdNextAnswer,
  injectUnknownAuthActionOnAttempt,
  loseNextAuthenticationReply,
  openLoginOnlyProviderAccount,
  reconnect,
  recoveryId,
  returnToProvider,
  revoke,
  selectWorkspaceThenReturn,
  signIn,
  unloadSource,
  workspaceSelection,
} from "../support/helpers/provider-authentication";
import {
  chooseProviderSetting,
  chooseProviderToCopy,
  copySignInCommand,
  createDuplicate,
  openDuplicateSheet,
  readConfiguredProvider,
  readHomeFile,
  saveProviderText,
} from "../support/helpers/provider-instances";
import {
  backToProviderList,
  expectNoUpdateFailure,
  expectRowReadsVersionAndModels,
  expectRowReportsUpdateFailure,
  openProviderInstallation,
  refreshFromOtherClient,
  refreshProviderDetails,
  runFailingUpdate,
  updateFailureTest,
} from "../support/helpers/provider-update-failure";
import { stripServerFeature } from "../support/helpers/server-features";
import { getServerId } from "../support/helpers/server-id";
import {
  expectInstallOpensGuide,
  expectProviderInstalledInSettings,
  expectProviderNotOnHost,
  findAcpCatalogProvider,
  installAcpCatalogProvider,
  leaveProviderDetail,
  openAddProvider,
  openProviderDetail,
  openSettingsHost,
  openSettingsHostSection,
} from "../support/helpers/settings";

const CUSTOM_PROVIDER = {
  id: "junie",
  name: "Junie",
  // The Add provider catalog's guide. The CLI is not installed where these tests run.
  installGuide: "https://junie.jetbrains.com/docs/junie-cli-acp.html",
} as const;

const PLUGIN_PROVIDER = {
  id: "direct-example",
  name: "Direct provider example",
  pluginId: "provider-direct-example",
} as const;

const REQUIRED_SECRET_PROVIDER = "Required secret fixture";

/** A provider that cannot start without its key. */
const REQUIRED_SECRET_PLUGIN = {
  id: "provider-required-secret",
  entryFile: "index.server.ts",
  source: `import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";

export default function contribute(server: PluginServerContext) {
  server.registerProvider({
    id: "required-secret",
    label: ${JSON.stringify(REQUIRED_SECRET_PROVIDER)},
    command: [process.execPath],
    instance: {
      instanceSettings: {
        schema: z.object({}),
        fields: [{ type: "secret", key: "apiKey", label: "API key", required: true }],
      },
    },
    async connect() {
      let listener = (_event: unknown) => {};
      return {
        version: 1,
        capabilities: ["prompt.message"],
        async send(input) {
          if (input.type === "catalog") {
            const catalog = { models: [], modes: [], thinkingOptions: [] };
            listener({ type: "catalog", requestId: input.requestId, catalog });
          }
          if ("requestId" in input) {
            listener({ type: "request.completed", requestId: input.requestId });
          }
        },
        onEvent(next) {
          listener = next;
          return () => {};
        },
        async close() {},
      };
    },
  });
  return () => undefined;
}
`,
} as const;

const INSTANCE_ID = "claude-work";
const INSTANCE_SECRET = "sk-e2e-instance-secret";
// Unroutable: Claude starts without a key too, on whatever login the machine running this has.
const INSTANCE_BASE_URL = "https://gateway.invalid/api/anthropic";
const IN_FLIGHT_MODEL_ID = "in-flight-model";
const MOBILE_VIEWPORT = { width: 390, height: 844 };
const MISSING_NOTICE = '[data-testid="provider-detail-missing"]';
const CONFIG_RESPONSE = "set_daemon_config_response";

interface ProviderRemovalDaemonClient {
  connect(): Promise<void>;
  close(): Promise<void>;
  getDaemonConfig(): Promise<{ config: { pluginsEnabled?: boolean } }>;
  patchDaemonConfig(config: {
    removeProviders?: string[];
    pluginsEnabled?: boolean;
  }): Promise<unknown>;
  installDirectoryPlugin(path: string): Promise<unknown>;
  removePlugin(pluginId: string): Promise<void>;
  getProvidersSnapshot(): Promise<{
    entries: Array<{ provider: string; source?: "builtin" | "custom" }>;
  }>;
}

async function expectCatalogArtwork(
  page: Page,
  id: "devin" | "hermes" | "kiro",
  name: string,
): Promise<string> {
  await findAcpCatalogProvider(page, name);
  const row = page.getByTestId(`provider-catalog-row-${id}`);
  await expect(row).toBeVisible();
  const icon = row.locator("svg").first();
  await expect(icon).toBeVisible();
  await expect.poll(() => icon.locator("*").count()).toBeGreaterThan(0);
  return icon.evaluate((node) => node.innerHTML);
}

async function removeCustomProvider(client: ProviderRemovalDaemonClient): Promise<void> {
  await client.patchDaemonConfig({ removeProviders: [CUSTOM_PROVIDER.id] });
}

async function expectProviderSource(
  client: ProviderRemovalDaemonClient,
  source: "custom" | undefined,
): Promise<void> {
  await expect
    .poll(async () => {
      const snapshot = await client.getProvidersSnapshot();
      return snapshot.entries.find((entry) => entry.provider === CUSTOM_PROVIDER.id)?.source;
    })
    .toBe(source);
}

async function clickRemoveProviderAndAcceptWarning(
  page: Page,
  { name, consequence }: { name: string; consequence: string },
): Promise<Dialog> {
  let warning: Dialog | undefined;
  page.once("dialog", (dialog) => {
    warning = dialog;
    expect(dialog.message()).toContain(`Remove ${name}?`);
    expect(dialog.message()).toContain(consequence);
    void dialog.accept();
  });
  await page.getByTestId("provider-remove").click();
  if (!warning) {
    throw new Error("Expected a provider removal confirmation dialog, but none was shown.");
  }
  return warning;
}

/** Records whether the page ever says its provider isn't on the host, however briefly. */
async function watchForMissingNotice(page: Page): Promise<void> {
  await page.evaluate((selector) => {
    const flags = window as unknown as { sawMissingNotice?: boolean };
    flags.sawMissingNotice = false;
    new MutationObserver(() => {
      if (document.querySelector(selector)) flags.sawMissingNotice = true;
    }).observe(document.body, { childList: true, subtree: true });
  }, MISSING_NOTICE);
}

async function expectMissingNoticeNeverShown(page: Page): Promise<void> {
  const saw = await page.evaluate(
    () => (window as unknown as { sawMissingNotice?: boolean }).sawMissingNotice,
  );
  expect(saw).toBe(false);
}

async function openMockAgentAtMobileBreakpoint(page: Page) {
  await page.setViewportSize(MOBILE_VIEWPORT);
  const session = await seedMockAgentWorkspace({
    repoPrefix: "provider-sheet-stack-",
    title: "Provider sheet stack e2e",
  });
  await openAgentRoute(page, session);
  await expectComposerVisible(page);
  await expect(page.getByRole("button", { name: /Select model/ })).toBeVisible({
    timeout: 30_000,
  });
  return session;
}

async function openProviderSettingsFromModelSelector(page: Page) {
  await openCompactModelPage(page);
  await page.getByRole("button", { name: /Open .* settings/ }).click();
  await expect(page.getByTestId("provider-settings-sheet")).toBeVisible({ timeout: 10_000 });
}

async function expectModelPageVisible(page: Page) {
  await expect(page.getByTestId("mobile-model-page")).toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole("button", { name: /Open .* settings/ })).toBeVisible();
}

async function closeSheetByHeaderButton(page: Page, testId: string) {
  const sheet = page.getByTestId(testId);
  await sheet.getByLabel("Close", { exact: true }).click();
  await expect(sheet).not.toBeVisible({ timeout: 10_000 });
}

async function expectOverlayAbove(page: Page, frontTestId: string, backTestId: string) {
  const frontCoversBack = await page.evaluate(
    ({ frontTestId: frontId, backTestId: backId }) => {
      const front = document.querySelector(`[data-testid="${frontId}"]`);
      const back = document.querySelector(`[data-testid="${backId}"]`);
      if (!(front instanceof HTMLElement) || !(back instanceof HTMLElement)) return false;

      const frontRect = front.getBoundingClientRect();
      const backRect = back.getBoundingClientRect();
      const left = Math.max(frontRect.left, backRect.left);
      const right = Math.min(frontRect.right, backRect.right);
      const top = Math.max(frontRect.top, backRect.top);
      const bottom = Math.min(frontRect.bottom, backRect.bottom);
      if (left >= right || top >= bottom) return false;

      const topElement = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
      return topElement != null && front.contains(topElement);
    },
    { frontTestId, backTestId },
  );
  expect(frontCoversBack).toBe(true);
}

async function hasFocusWithin(locator: Locator): Promise<boolean> {
  return locator.evaluate((element) => element.contains(document.activeElement));
}

async function expectProviderSettingsVisible(page: Page) {
  await expect(page.getByTestId("provider-settings-sheet")).toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole("button", { name: "Add model" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Diagnostic report" })).toBeVisible();
}

async function exerciseProviderSettingsStack(page: Page) {
  await expectProviderSettingsVisible(page);

  await page.getByRole("button", { name: "Add model" }).click();
  await expect(page.getByTestId("add-custom-model-sheet")).toBeVisible({ timeout: 10_000 });
  await closeSheetByHeaderButton(page, "add-custom-model-sheet");
  await expect(page.getByPlaceholder("e.g. openai/gpt-5")).not.toBeVisible({ timeout: 10_000 });
  await expectProviderSettingsVisible(page);

  await page.getByRole("button", { name: "Diagnostic report" }).click();
  await expect(page.getByTestId("provider-diagnostic-sheet")).toBeVisible({ timeout: 10_000 });
  await page.getByRole("button", { name: /Refresh diagnostic/ }).click();
  await expect(page.getByTestId("provider-diagnostic-sheet")).toBeVisible({ timeout: 10_000 });
  await closeSheetByHeaderButton(page, "provider-diagnostic-sheet");
  await expectProviderSettingsVisible(page);

  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expectProviderSettingsVisible(page);
  // The Models header puts the model count before it: "12 · Checked just now".
  await expect(page.getByText(/Checked just now$/)).toBeVisible({ timeout: 30_000 });
}

// ---------------------------------------------------------------------------
// Provider catalog, in-flight state, and removal
// ---------------------------------------------------------------------------

test.describe("Provider settings, catalog, and removal", () => {
  test("#7087: the provider catalog shows Devin, Hermes, and Kiro artwork", async ({ page }) => {
    await gotoAppShell(page);
    await openSettings(page);
    await openSettingsHost(page, getServerId());
    await openSettingsHostSection(page, getServerId(), "providers");
    await openAddProvider(page);

    const icons = [
      await expectCatalogArtwork(page, "devin", "Devin CLI"),
      await expectCatalogArtwork(page, "hermes", "Hermes"),
      await expectCatalogArtwork(page, "kiro", "Kiro CLI"),
    ];
    expect(new Set(icons).size).toBe(icons.length);
  });

  test("shows in-flight progress while adding a custom model and refreshing diagnostics", async ({
    page,
  }) => {
    const gate = await installDaemonWebSocketGate(page);
    await openCustomModels(page);

    await test.step("says Adding... on the Add button while a custom model is saved", async () => {
      await page.getByRole("button", { name: "Add model", exact: true }).click();
      const sheet = page.getByTestId("add-custom-model-sheet");
      await page.getByPlaceholder("e.g. openai/gpt-5").fill(IN_FLIGHT_MODEL_ID);
      gate.holdNextServerMessage("set_daemon_config_response");
      await sheet.getByRole("button", { name: "Add", exact: true }).click();
      await gate.waitForHeldServerMessage("set_daemon_config_response");

      const adding = sheet.getByRole("button", { name: "Adding...", exact: true });
      await expect(adding.getByRole("progressbar")).toBeVisible();
      await expect(adding).toBeDisabled();

      gate.releaseHeldServerMessage("set_daemon_config_response");
      await expect(sheet).toBeHidden({ timeout: 30_000 });
      await removeCustomModel(page, IN_FLIGHT_MODEL_ID);
    });

    await test.step("shows the diagnostic report running again on its re-run button", async () => {
      await page.getByRole("button", { name: "Diagnostic report", exact: true }).click();
      const sheet = page.getByTestId("provider-diagnostic-sheet");
      const rerun = sheet.getByRole("button", { name: "Refresh diagnostic", exact: true });
      await expect(rerun).toBeEnabled({ timeout: 30_000 });
      // Copy has a report to copy once the first run is in.
      await expect(sheet.getByRole("button", { name: "Copy diagnostic" })).toBeEnabled();

      gate.holdNextServerMessage("provider_diagnostic_response");
      await rerun.click();
      await gate.waitForHeldServerMessage("provider_diagnostic_response");

      const running = sheet.getByRole("button", { name: "Refreshing diagnostic", exact: true });
      await expect(running.getByRole("progressbar")).toBeVisible();
      await expect(running).toBeDisabled();

      gate.releaseHeldServerMessage("provider_diagnostic_response");
      await expect(rerun).toBeEnabled({ timeout: 30_000 });
    });
  });

  test("removes a custom provider from Settings and reports external removal", async ({ page }) => {
    test.setTimeout(120_000);
    const client = await connectDaemonClient<ProviderRemovalDaemonClient>({
      clientIdPrefix: "provider-removal-e2e",
    });

    try {
      await removeCustomProvider(client);
      const gate = await installDaemonWebSocketGate(page);
      await gotoAppShell(page);
      await openSettings(page);
      await openSettingsHost(page, getServerId());
      await openSettingsHostSection(page, getServerId(), "providers");

      await test.step("built-in provider has no Danger zone", async () => {
        await openProviderDetail(page, "Claude");
        await expect(page.getByTestId("provider-remove")).toHaveCount(0);
        await leaveProviderDetail(page);
      });

      await test.step("installs custom provider, checks install guide, and removes in-flight cleanly", async () => {
        await openAddProvider(page);
        await installAcpCatalogProvider(page, CUSTOM_PROVIDER.name);
        await expectProviderInstalledInSettings(page, CUSTOM_PROVIDER.name);
        await expectProviderSource(client, "custom");

        await openProviderDetail(page, CUSTOM_PROVIDER.name);
        await expectInstallOpensGuide(page, CUSTOM_PROVIDER.installGuide);
        await expect(page.getByTestId("provider-remove")).toBeVisible();
        await watchForMissingNotice(page);
        gate.holdNextServerMessage(CONFIG_RESPONSE);
        await clickRemoveProviderAndAcceptWarning(page, {
          name: CUSTOM_PROVIDER.name,
          consequence: "This deletes the provider entry from config.json.",
        });
        await gate.waitForHeldServerMessage(CONFIG_RESPONSE);
        await expectProviderSource(client, undefined);
        // Until the removal is answered, the page keeps the provider and the pressed button says so.
        const removeButton = page.getByTestId("provider-remove");
        await expect(removeButton).toHaveText("Removing...");
        await expect(removeButton.getByRole("progressbar")).toBeVisible();
        await expect(removeButton).toBeDisabled();
        await expect(page.getByTestId("provider-detail-title")).toHaveText(CUSTOM_PROVIDER.name);
        gate.releaseHeldServerMessage(CONFIG_RESPONSE);
        // Removing leaves the provider's page for the list, without first calling it missing.
        await expect(page.getByTestId("provider-list")).toBeVisible();
        await expectMissingNoticeNeverShown(page);

        await expect(
          page.getByRole("button", {
            name: `${CUSTOM_PROVIDER.name} provider details`,
            exact: true,
          }),
        ).toHaveCount(0);
      });

      await test.step("says a provider removed elsewhere while its page is open isn't on this host", async () => {
        await openAddProvider(page);
        await installAcpCatalogProvider(page, CUSTOM_PROVIDER.name);
        await expectProviderInstalledInSettings(page, CUSTOM_PROVIDER.name);
        await openProviderDetail(page, CUSTOM_PROVIDER.name);

        await removeCustomProvider(client);
        await expectProviderNotOnHost(page);
        await leaveProviderDetail(page);
      });
    } finally {
      await removeCustomProvider(client).catch(() => undefined);
      await client.close().catch(() => undefined);
    }
  });

  test("does not offer Remove for a plugin-registered provider", async ({ page }) => {
    test.setTimeout(120_000);
    const client = await connectDaemonClient<ProviderRemovalDaemonClient>({
      clientIdPrefix: "provider-removal-e2e",
    });

    const plugin = await copyPluginExample("provider-direct");
    try {
      const previous = await client.getDaemonConfig();
      try {
        await client.patchDaemonConfig({ pluginsEnabled: true });
        await client.installDirectoryPlugin(plugin.directory);

        await gotoAppShell(page);
        await approveClientPluginsInUi(page, [PLUGIN_PROVIDER.pluginId]);
        await openSettings(page);
        await openSettingsHost(page, getServerId());
        await openSettingsHostSection(page, getServerId(), "providers");

        const pluginProviderRow = page.getByRole("button", {
          name: `${PLUGIN_PROVIDER.name} provider details`,
          exact: true,
        });
        await expect(pluginProviderRow).toBeVisible();
        await openProviderDetail(page, PLUGIN_PROVIDER.name);
        await expect(page.getByTestId("provider-remove")).toHaveCount(0);
        await leaveProviderDetail(page);

        // The provider survives a removeProviders patch pointed at it: the
        // plugin, not config.json, owns the definition.
        await client.patchDaemonConfig({ removeProviders: [PLUGIN_PROVIDER.id] });
        await expect(pluginProviderRow).toBeVisible();
      } finally {
        await client.removePlugin(PLUGIN_PROVIDER.pluginId).catch(() => undefined);
        await client
          .patchDaemonConfig({ pluginsEnabled: previous.config.pluginsEnabled })
          .catch(() => undefined);
      }
    } finally {
      await client.close().catch(() => undefined);
      await plugin.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// Provider instances
// ---------------------------------------------------------------------------

test("duplicates a provider, configures it, renames it and deletes it", async ({ page }) => {
  test.setTimeout(120_000);
  // The cleanup below deletes this ID, so this test must be what creates it.
  expect(await readConfiguredProvider(INSTANCE_ID)).toBeUndefined();
  const client = await connectDaemonClient<ProviderRemovalDaemonClient>({
    clientIdPrefix: "provider-instances-e2e",
  });
  try {
    await gotoAppShell(page);
    await openSettings(page);
    await openSettingsHost(page, getServerId());
    await openSettingsHostSection(page, getServerId(), "providers");

    await test.step("duplicates Claude with default settings and lands on it", async () => {
      await openDuplicateSheet(page);
      await chooseProviderToCopy(page, "Codex");
      await chooseProviderToCopy(page, "Claude");
      await createDuplicate(page, { name: "Work" });
      expect(await readConfiguredProvider(INSTANCE_ID)).toEqual({
        extends: "claude",
        label: "Work",
      });
      await expect(page.getByTestId("provider-settings-form")).toBeVisible();
    });

    await test.step("copies the terminal sign-in command", async () => {
      const mode = (name: string) => page.getByRole("button", { name, exact: true });
      await expect(mode("Default")).toHaveAttribute("aria-selected", "true");
      await expect(page.getByTestId("provider-sign-in-command")).toHaveCount(0);
      await mode("Custom").click();
      await saveProviderText(page, { field: "Config folder", value: "/tmp/paseo-custom-login" });
      await expect(page.getByTestId("provider-sign-in-command")).toContainText(
        "/tmp/paseo-custom-login",
      );
      await mode("Managed").click();
      await expect(page.getByTestId("provider-sign-in-command")).toContainText(INSTANCE_ID);
      await expect(page.getByTestId("provider-sign-in-command")).toContainText("claude auth login");
      expect(await copySignInCommand(page)).toContain("claude auth login");
      await mode("Default").click();
      await expect(page.getByTestId("provider-sign-in-command")).toHaveCount(0);
    });

    await test.step("saves a Base URL and a name without losing the key typed beside them", async () => {
      await chooseProviderSetting(page, {
        field: "Credential source",
        current: "CLI login",
        next: "API key",
      });
      await expect(page.getByTestId("provider-sign-in-command")).toHaveCount(0);
      const apiKey = page.getByRole("textbox", { name: "API key", exact: true });
      await apiKey.fill(INSTANCE_SECRET);
      await saveProviderText(page, { field: "Base URL", value: INSTANCE_BASE_URL });
      // The new name shows only after everything the Base URL save published has arrived.
      await saveProviderText(page, { field: "Name", value: "Work account" });
      await expect(page.getByTestId("provider-detail-title")).toHaveText("Work account");
      await expect(apiKey).toHaveValue(INSTANCE_SECRET);
      // Claude owns its login, so a key still to be typed is no fault of the provider.
      await expect(page.getByText("API key required")).toHaveCount(0);
      await expect(page.getByText("missing required secrets")).toHaveCount(0);
    });

    await test.step("saves the key, keeping it out of config.json", async () => {
      await page.getByRole("button", { name: "Save API key", exact: true }).click();

      await expect(page.getByRole("button", { name: "Clear API key", exact: true })).toBeEnabled();
      await expect(page.getByRole("textbox", { name: "API key", exact: true })).toHaveValue("");
      await expect
        .poll(() => readConfiguredProvider(INSTANCE_ID))
        .toMatchObject({
          label: "Work account",
          instanceSettings: {
            credentialSource: "api_key",
            baseUrl: INSTANCE_BASE_URL,
          },
        });
      expect(await readHomeFile("config.json")).not.toContain(INSTANCE_SECRET);
      expect(await readHomeFile("provider-secrets.json")).toBe("");
      await page.getByRole("button", { name: "Managed", exact: true }).click();
      await expect
        .poll(() => readConfiguredProvider(INSTANCE_ID))
        .toMatchObject({
          instanceSettings: {
            configDir: { mode: "managed" },
            credentialSource: "api_key",
            baseUrl: INSTANCE_BASE_URL,
          },
        });
      expect(await readHomeFile("config.json")).not.toContain(INSTANCE_SECRET);
    });

    await test.step("deletes it with its saved key", async () => {
      await clickRemoveProviderAndAcceptWarning(page, {
        name: "Work account",
        consequence: "any folder Paseo manages",
      });
      await expect(page.getByTestId("provider-list")).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Work account provider details", exact: true }),
      ).toHaveCount(0);
      expect(await readConfiguredProvider(INSTANCE_ID)).toBeUndefined();
      expect(await readHomeFile("provider-secrets.json")).toBe("");
    });
  } finally {
    await client.patchDaemonConfig({ removeProviders: [INSTANCE_ID] }).catch(() => undefined);
    await client.close().catch(() => undefined);
  }
});

test("names the secret a plugin provider requires until it is saved", async ({ page }) => {
  test.setTimeout(120_000);
  await withInstalledDirectoryPlugins([REQUIRED_SECRET_PLUGIN], async () => {
    await gotoAppShell(page);
    await openSettings(page);
    await openSettingsHost(page, getServerId());
    await openSettingsHostSection(page, getServerId(), "providers");
    await openProviderDetail(page, REQUIRED_SECRET_PROVIDER);

    // The key is setup left to do, said once and by its field's name.
    await expect(page.getByTestId("provider-error")).toContainText("API key required", {
      timeout: 30_000,
    });
    await expect(page.getByTestId("provider-error")).not.toContainText("missing required");
    await expect(page.getByText("Couldn't check this installation")).toHaveCount(0);

    await saveProviderText(page, { field: "API key", value: INSTANCE_SECRET });

    await expect(page.getByTestId("provider-error")).toHaveCount(0, { timeout: 30_000 });
  });
});

test("offers no provider instances on a host without the feature", async ({ page }) => {
  await stripServerFeature(page, { port: getE2EDaemonPort(), feature: "providerInstances" });
  await gotoAppShell(page);
  await openSettings(page);
  await openSettingsHost(page, getServerId());
  await openSettingsHostSection(page, getServerId(), "providers");

  await expect(page.getByTestId("provider-row-claude")).toBeVisible();
  await expect(page.getByRole("button", { name: "Duplicate a provider" })).toHaveCount(0);

  await openProviderDetail(page, "Claude");
  await expect(page.getByRole("button", { name: "Diagnostic report" })).toBeVisible();
  // The host still publishes Claude's settings in its snapshot.
  await expect(page.getByTestId("provider-settings-form")).toHaveCount(0);
  await expect(page.getByTestId("provider-duplicate")).toHaveCount(0);
  await expect(page.getByTestId("provider-advanced")).toHaveCount(0);
});

// ---------------------------------------------------------------------------
// Provider settings overlay stack & model discovery timeout
// ---------------------------------------------------------------------------

test.describe("provider settings overlay stack", () => {
  test("provider settings covers the desktop model selector without closing it", async ({
    page,
  }) => {
    const session = await seedMockAgentWorkspace({
      repoPrefix: "provider-modal-layer-",
      title: "Provider modal layer e2e",
    });

    try {
      await openAgentRoute(page, session);
      await expectComposerVisible(page);

      await page.getByRole("button", { name: /Select model/ }).click();
      const selector = page.getByTestId("combobox-desktop-container");
      await expect(selector).toBeVisible({ timeout: 10_000 });
      const searchInput = page.getByRole("textbox", { name: /search models/i });
      await expect(searchInput).toBeFocused();
      await page.keyboard.press("Shift+Tab");
      await expect.poll(() => hasFocusWithin(selector)).toBe(true);

      await page.keyboard.press("Shift+?");
      const shortcuts = page.getByTestId("keyboard-shortcuts-dialog");
      await expect(shortcuts).toBeVisible({ timeout: 10_000 });
      await expect(page.getByPlaceholder("Search shortcuts")).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(shortcuts).not.toBeVisible({ timeout: 10_000 });
      await expect(selector).toBeVisible();

      await page.keyboard.press("ControlOrMeta+K");
      const commandCenter = page.getByTestId("command-center-panel");
      await expect(commandCenter).toBeVisible({ timeout: 10_000 });
      await expect(commandCenter.getByTestId("command-center-input")).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(commandCenter).not.toBeVisible({ timeout: 10_000 });
      await expect(selector).toBeVisible();

      await page.keyboard.press("ControlOrMeta+K");
      await expect(commandCenter).toBeVisible({ timeout: 10_000 });
      await commandCenter.getByTestId("command-center-input").fill("add project");
      await commandCenter.getByText("Add project", { exact: true }).click();
      const addProject = page.getByTestId("add-project-flow");
      await expect(addProject).toBeVisible({ timeout: 10_000 });
      await page.keyboard.press("Escape");
      await expect(addProject).not.toBeVisible({ timeout: 10_000 });
      await expect(selector).toBeVisible();

      const settingsButton = page.getByTestId("selector-header-settings-mock");
      await settingsButton.click();

      const settings = page.getByTestId("provider-settings-sheet");
      await expect(settings).toBeVisible({ timeout: 10_000 });
      await expectOverlayAbove(page, "provider-settings-sheet", "combobox-desktop-container");

      await page.keyboard.press("Escape");
      await expect(settings).not.toBeVisible({ timeout: 10_000 });
      await expect(selector).toBeVisible();
      await expect(settingsButton).toBeFocused();
    } finally {
      await session.cleanup();
    }
  });

  test("provider settings and children close back to the Model page, then Back reaches Home", async ({
    page,
  }) => {
    test.setTimeout(180_000);

    const session = await openMockAgentAtMobileBreakpoint(page);

    try {
      await openProviderSettingsFromModelSelector(page);
      await exerciseProviderSettingsStack(page);
      await closeSheetByHeaderButton(page, "provider-settings-sheet");

      await expectModelPageVisible(page);
      await page.getByRole("button", { name: /Open .* settings/ }).click();
      await expect(page.getByTestId("provider-settings-sheet")).toBeVisible({ timeout: 10_000 });
      await exerciseProviderSettingsStack(page);
      await closeSheetByHeaderButton(page, "provider-settings-sheet");

      await expectModelPageVisible(page);
      await page.getByTestId("sheet-header-back").click();
      await expect(page.getByTestId("mobile-model-page")).toHaveCount(0);
      await expect(page.getByTestId("agent-controls-settings-list")).toBeVisible();
      await closeSheetByHeaderButton(page, "agent-controls-model-sheet");
    } finally {
      await session.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// Provider update failure
// ---------------------------------------------------------------------------

updateFailureTest(
  "a refresh clears a failed update from the provider's page and its row",
  async ({ providerUpdateFailure: { page, otherClient } }) => {
    await openProviderInstallation(page, { approvePlugin: true });

    await test.step("Refresh on the page clears the failure", async () => {
      await runFailingUpdate(page);
      await refreshProviderDetails(page);
      await expectNoUpdateFailure(page);
    });

    await test.step("the row in the list reads the version and models again", async () => {
      await backToProviderList(page);
      await expectRowReadsVersionAndModels(page);
    });

    await test.step("a refresh from another client clears the page", async () => {
      await openProviderInstallation(page);
      await runFailingUpdate(page);
      await refreshFromOtherClient(otherClient);
      await expectNoUpdateFailure(page);
    });

    await test.step("a refresh from another client clears the row on the open list", async () => {
      await runFailingUpdate(page);
      await backToProviderList(page);
      // Without a refresh, the row still reports the failure.
      await expectRowReportsUpdateFailure(page);
      await refreshFromOtherClient(otherClient);
      await expectRowReadsVersionAndModels(page);
    });
  },
);

// ---------------------------------------------------------------------------
// Provider authentication flows & recovery
// ---------------------------------------------------------------------------

authTest.describe("Provider authentication", () => {
  authTest(
    "completes sequential sign-in, enforces revoke/policy/error handling, and distinguishes cancellation timing",
    async ({ authentication }) => {
      await authTest.step(
        "sequential plain/secret input links provider and clears errors",
        async () => {
          await expectProviderNeedsSignIn(authentication);
          await signIn(authentication, "sequential");
          await expect(
            authentication.page.getByText("Compare code", { exact: true }),
          ).toBeVisible();
          await expect(authentication.page.getByText("SECRET_CODE", { exact: true })).toBeVisible();
          await assertStoredReceiptHoldsOnlyIds(authentication);
          await answer(authentication, "Name", "Synthetic account");
          await expect(authentication.page.getByLabel("Key", { exact: true })).toHaveAttribute(
            "type",
            "password",
          );
          await answer(authentication, "Key", "synthetic-secret");
          await expectConnected(authentication, "Synthetic account");
          await expect(
            authentication.page.getByRole("button", { name: "Sign in again", exact: true }),
          ).toBeVisible();
          await expectProviderReady(authentication);
          await assertReceiptRetired(authentication);
        },
      );

      await authTest.step(
        "revoke failures keep the account connected, disconnect resets",
        async () => {
          await control(authentication, "revoke-fail");
          await revoke(authentication);
          await expect(authentication.page.getByText(/Unable to revoke/)).toBeVisible();
          await expect(
            authentication.page.getByText("Connected · Synthetic account", { exact: true }),
          ).toBeVisible();
          await disconnect(authentication);
        },
      );

      await authTest.step("safe policy and raw errors surface sanitized feedback", async () => {
        await signIn(authentication, "safe-policy");
        await expect(
          authentication.page.getByText("Team policy forbids API keys.", { exact: true }),
        ).toBeVisible();
        await signIn(authentication, "raw-error");
        await expect(
          authentication.page.getByText("Sign-in failed", { exact: true }),
        ).toBeVisible();
        await expect(authentication.page.getByText("SECRET_RAW_AUTHENTICATION_ERROR")).toHaveCount(
          0,
        );
      });

      await authTest.step(
        "explicit cancellation distinguishes cancelled from admitted save too late",
        async () => {
          await signIn(authentication, "browser");
          await cancel(authentication);
          await expect(
            authentication.page.getByText("Sign-in cancelled", { exact: true }).first(),
          ).toBeVisible();
          await signIn(authentication, "late");
          await answer(authentication, "Name", "Late account");
          await answer(authentication, "Key", "late-secret");
          await expect(
            authentication.page.getByText("Finishing...", { exact: true }),
          ).toBeVisible();
          await cancel(authentication);
          await expect(authentication.page.getByText(/Cancellation was too late/)).toBeVisible();
          await control(authentication, "release");
          await expectConnected(authentication, "Late account");
        },
      );
    },
  );

  authTest(
    "browser-only handoff and reopening/reconnect retain the same attempt and provider selection",
    async ({ authentication, withWorkspace }) => {
      const workspace = await withWorkspace();
      await selectWorkspaceThenReturn(authentication, workspace);
      const selection = await workspaceSelection(authentication);
      await signIn(authentication, "browser");
      await expect(
        authentication.page.getByRole("button", { name: "Check sign-in status", exact: true }),
      ).toBeVisible();
      // The attempt shows before it is saved, so wait for the save.
      await expect.poll(() => recoveryId(authentication)).not.toBeNull();
      const attemptId = await recoveryId(authentication);
      await browserHandoff(authentication);
      await returnToProvider(authentication);
      await expect(
        authentication.page.getByText("Approve browser sign-in", { exact: true }),
      ).toBeVisible();
      await reconnect(authentication);
      expect(await recoveryId(authentication)).toBe(attemptId);
      expect(await workspaceSelection(authentication)).toBe(selection);
      await compact(authentication);
      await copyCode(authentication);
      await expect(authentication.page.getByText("SECRET_CODE", { exact: true })).toBeInViewport({
        ratio: 1,
      });
      await control(authentication, "release");
      await expectConnected(authentication, "Browser account");
      await expect(
        authentication.page.getByRole("button", { name: "Sign-in method (browser)", exact: true }),
      ).toBeVisible();
      await disconnect(authentication);
    },
  );

  authTest(
    "client browser policy failures keep actionable link and clipboard errors visible",
    async ({ authentication }) => {
      await signIn(authentication, "browser");
      await blockBrowserActions(authentication);
      await authentication.page.getByRole("button", { name: "Browser", exact: true }).click();
      await expect(authentication.page.getByText(/Unable to open link/)).toBeVisible();
      await authentication.page.getByRole("button", { name: "Copy link", exact: true }).click();
      await expect(authentication.page.getByText(/Unable to copy/)).toBeVisible();
      await cancel(authentication);
    },
  );

  authTest(
    "lost input and cancellation acknowledgements recover cleanly without resubmitting",
    async ({ authentication }) => {
      await authTest.step("lost input reply reconnects to the same attempt", async () => {
        await signIn(authentication, "sequential");
        const lost = await loseNextAuthenticationReply(authentication, "input");
        await answer(authentication, "Name", "Recovered account");
        await expect.poll(lost).toBe(true);
        await expect(authentication.page.getByLabel("Key", { exact: true })).toBeVisible();
        await answer(authentication, "Key", "synthetic-secret");
        await expectConnected(authentication, "Recovered account");
        await disconnect(authentication);
      });

      await authTest.step(
        "lost cancellation reply reports unknown and reobserves cancelled",
        async () => {
          await signIn(authentication, "browser");
          const lost = await loseNextAuthenticationReply(authentication, "cancel");
          await cancel(authentication);
          await expect.poll(lost).toBe(true);
          await expect(
            authentication.page.getByText(/Cancellation outcome is unknown/),
          ).toBeVisible();
          await expect(
            authentication.page.getByText("Sign-in cancelled", { exact: true }).first(),
          ).toBeVisible();
        },
      );
    },
  );

  authTest(
    "a retry rejected while a timed-out save still runs preserves recovery until a later explicit retry succeeds",
    async ({ authentication }) => {
      authTest.setTimeout(90_000);
      await signIn(authentication, "late");
      await answer(authentication, "Name", "Unknown result account");
      await answer(authentication, "Key", "late-secret");
      await expect(authentication.page.getByText("Finishing...", { exact: true })).toBeVisible();
      await expect(
        authentication.page.getByText(
          "Authentication save timed out; result unknown. Check source status",
          { exact: true },
        ),
      ).toBeVisible({ timeout: 40_000 });
      const failedId = await recoveryId(authentication);
      expect(failedId).toBeTruthy();
      await authentication.page.getByRole("button", { name: "Retry sign-in", exact: true }).click();
      await expect(
        authentication.page.getByText(/The host is still finishing the previous save/),
      ).toBeVisible();
      await expect(authentication.page.getByText("Sign-in failed", { exact: true })).toBeVisible();
      expect(await recoveryId(authentication)).toBe(failedId);
      await cancel(authentication);
      await expect(authentication.page.getByText(/Cancellation was too late/)).toBeVisible();
      await control(authentication, "release");
      await expect(
        authentication.page.getByText("Connected · Unknown result account", { exact: true }),
      ).toBeVisible();
      await signIn(authentication, "browser");
      await expect(
        authentication.page.getByText("Approve browser sign-in", { exact: true }),
      ).toBeVisible();
      await cancel(authentication);
    },
  );

  authTest(
    "stale input in transit cannot answer the replacement prompt",
    async ({ authentication }) => {
      await signIn(authentication, "fallback");
      const held = await holdNextAnswer(authentication);
      await answer(authentication, "Name", "stale-value");
      await held.pending;
      await control(authentication, "release");
      await expect(authentication.page.getByLabel("Key", { exact: true })).toBeVisible();
      held.release();
      await answer(authentication, "Key", "synthetic-secret");
      await expectConnected(authentication, "Automatic");
    },
  );

  authTest(
    "independent effective provider configuration stays available while the source is signed out or unavailable",
    async ({ authentication }) => {
      await configureIndependentProvider(authentication);
      await expect(authentication.page.getByText("Signed out", { exact: true })).toBeVisible();
      await expect(
        authentication.page.getByText(
          "Provider available with its effective configuration; source sign-in is optional",
          { exact: true },
        ),
      ).toBeVisible();
      await expect(
        authentication.page.getByText("Configured model", { exact: true }),
      ).toBeVisible();
      await unloadSource(authentication);
      await expect(
        authentication.page.getByText("Authentication source unavailable", { exact: true }),
      ).toBeVisible();
      await expect(
        authentication.page.getByRole("button", { name: "Sign in", exact: true }),
      ).toHaveCount(0);
    },
  );

  authTest(
    "login-only source renders copy_command, skips unknown action types, and distinguishes env_override",
    async ({ authentication }) => {
      const injected = await injectUnknownAuthActionOnAttempt(authentication);
      await openLoginOnlyProviderAccount(authentication.page);
      await expectSignedOut(authentication);
      await signIn(authentication, "Command login");
      await copyCommand(
        authentication,
        "Copy CLI command",
        "paseo auth login synthetic-login-only --method command",
      );
      expect(injected()).toBe(true);
      await expectUnknownActionSkipped(authentication, "Should be skipped cleanly");
      await answer(authentication, "Account label", "Login-only app account");
      await expectLoginOnlyConnected(authentication, "Login-only app account");
      await control(authentication, "env-override");
      await expectEnvOverride(authentication, "SYNTHETIC_DEMO_KEY");
      await control(authentication, "env-override-no-key");
      await expectEnvOverrideWithoutKey(authentication);
    },
  );
});

// ---------------------------------------------------------------------------
// Model discovery timeout (requires custom e2eDaemonConfig worker)
// ---------------------------------------------------------------------------

const TIMEOUT_PICKERS = [
  { name: "desktop", width: 1200, openModelList: openModelPicker },
  { name: "compact", width: 390, openModelList: openCompactModelPage },
];

const timeoutTest = test.extend({
  e2eDaemonConfig: {
    version: 1,
    agents: {
      catalogRefreshTimeoutMs: 2000,
      providers: {
        "picker-timeout": {
          extends: "pi",
          label: "Pi timeout",
          enabled: true,
          command: [
            process.execPath,
            path.resolve("e2e/fixtures/fake-pi-rpc.mjs"),
            "--stall-model-discovery",
          ],
        },
      },
    },
  },
});

timeoutTest.describe("model discovery timeout", () => {
  for (const picker of TIMEOUT_PICKERS) {
    timeoutTest(
      `shows the discovery error with Retry in the ${picker.name} picker`,
      async ({ page, withWorkspace }) => {
        await page.setViewportSize({ width: 1200, height: 900 });
        const workspace = await withWorkspace({ prefix: "model-discovery-timeout-" });
        await gotoWorkspace(page, workspace.workspaceId);
        await clickNewChat(page);
        await expectComposerVisible(page);
        await page.setViewportSize({ width: picker.width, height: 900 });
        await picker.openModelList(page);
        await page.getByTestId("model-provider-picker-timeout").click();

        await expect(page.getByText(/Timed out refreshing Pi timeout/)).toBeVisible();
        await expect(page.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
      },
    );
  }
});
