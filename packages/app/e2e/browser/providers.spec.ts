import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Dialog, Locator } from "@playwright/test";
import { expect, test, type Page } from "../support/fixtures";
import {
  holdHostConfigWrites,
  openCompactModelPage,
  openModelPicker,
  seedModelProvider,
} from "../support/helpers/agent-profiles";
import { gotoAppShell, openSettings } from "../support/helpers/app";
import { expectComposerVisible } from "../support/helpers/composer";
import {
  cancelCommandButton,
  cancelEditCommand,
  createCustomCommandButton,
  echoAgentCommand,
  editCommandSheet,
  expectProviderPage,
  fillCustomCommand,
  launchCommandField,
  openCustomCommand,
  openEditCommand,
  readListedProviders,
  saveCommandButton,
  shownCommand,
} from "../support/helpers/custom-command";
import { openCustomModels, removeCustomModel } from "../support/helpers/custom-models";
import { connectDaemonClient } from "../support/helpers/daemon-client-loader";
import { getE2EDaemonPort } from "../support/helpers/daemon-port";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import { giveHostTwoConnections } from "../support/helpers/host-connection-switch";
import { clickNewChat, gotoWorkspace } from "../support/helpers/launcher";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { approveClientPluginsInUi } from "../support/helpers/plugin-execution-approval";
import { copyPluginExample } from "../support/helpers/plugin-fixture";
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
  cancelRename,
  chooseProviderAction,
  expectProviderActionDisabled,
  expectProviderActionEnabled,
  expectProviderActions,
  expectProviderStatus,
  expectRenameFields,
  expectTypingReplacesName,
  fillRenameFields,
  openProviderError,
  openRenameByMenu,
  openRenameByPencil,
  readBreadcrumbChevronSize,
  readProviderIconSize,
  renamePencil,
  saveRename,
} from "../support/helpers/provider-header";
import {
  dragHandle,
  dragHandles,
  dragProvider,
  expectDragHandleHidden,
  expectConfigWrites,
  expectDragHandleShown,
  expectListedOrder,
  expectPickerProviderOrder,
  listedLast,
  listedProviderNames,
  movedTo,
  placesOf,
  recordConfigWrites,
  refuseNextConfigWrite,
  seedReorderableProviders,
  touchDragProvider,
  withPluginProvider,
} from "../support/helpers/provider-order";
import { scrollOwner } from "../support/helpers/scroll-owner";
import {
  addVariable,
  chooseProviderSetting,
  chooseProviderToCopy,
  copySignInCommand,
  createDuplicate,
  editVariable,
  expectNoVariable,
  expectVariable,
  openDuplicateProvider,
  readConfiguredProvider,
  readHomeFile,
  removeVariable,
  saveProviderSettings,
  saveProviderText,
  submitDuplicate,
} from "../support/helpers/provider-instances";
import {
  chooseRowAction,
  expectRowMenuHidden,
  expectRowMenuShown,
  openRowMenu,
  providerListRow,
  providerRowSwitch,
  providerRowText,
  readHeaderMenuItems,
  readRowMenuItems,
  rowMenuButton,
  watchSwitch,
} from "../support/helpers/provider-row-menu";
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
import { expectNoSheetOpen, tapSheetBackdrop } from "../support/helpers/sheet";
import { seedWorkspace } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import {
  PAGES_WINDOW,
  SPLIT_WINDOW,
  expectProviderBesideList,
  expectProvidersListAlone,
  leaveSettings,
  openProviders,
} from "../support/helpers/settings-list-and-item";
import { expectPencilTouchTarget, pressTextBelowPencil } from "../support/helpers/title-pencil";
import {
  expectProviderPageLoaded,
  expectInstallOpensGuide,
  expectProviderInstalledInSettings,
  expectProviderNotOnHost,
  findAcpCatalogProvider,
  installAcpCatalogProvider,
  leaveProviderDetail,
  backToProviderKinds,
  chooseProviderKind,
  closeAddProvider,
  openAddProvider,
  openProviderRegistry,
  openProviderDetail,
  openSettingsHost,
  openSettingsHostSection,
  gotoProviderPage,
} from "../support/helpers/settings";
import { testWithProvider } from "../support/helpers/temporary-provider";
import { buildSettingsHostSectionRoute } from "@/utils/host-routes";

const CUSTOM_PROVIDER = {
  id: "junie",
  name: "Junie",
  // The Add provider catalog's guide. The CLI is not installed where these tests run.
  installGuide: "https://junie.jetbrains.com/docs/junie-cli-acp.html",
} as const;

const MOCK = { id: "mock", name: "Mock Load Test" } as const;
// A custom command that is not installed: its row has no Enabled switch.
const ROW_CUSTOM = { id: "row-custom", name: "Row custom", command: "row-custom-missing" } as const;
const ROW_COPY = { id: "codex-row-copy", name: "Row copy" } as const;
const ROW_RENAMED = { id: ROW_COPY.id, name: "Row renamed" } as const;

const PLUGIN_PROVIDER = {
  id: "direct-example",
  name: "Direct provider example",
  pluginId: "provider-direct-example",
} as const;

const DRAGGABLE = [
  { id: "drag-alpha", name: "Drag Alpha" },
  { id: "drag-bravo", name: "Drag Bravo" },
  { id: "drag-charlie", name: "Drag Charlie" },
] as const;
// A plugin may register an ID with a dot; config.json refuses one.
const DOTTED_PROVIDER = { id: "vendor.agent", name: "Vendor agent" } as const;
const INSTANCE_ID = "claude-work";
const CUSTOM_COMMAND_ID = "my-agent";
const INSTANCE_SECRET = "sk-e2e-instance-secret";
const IN_FLIGHT_MODEL_ID = "in-flight-model";
const MOBILE_VIEWPORT = { width: 390, height: 844 };
const MISSING_NOTICE = '[data-testid="provider-detail-missing"]';
const CONFIG_RESPONSE = "set_daemon_config_response";
const REFRESH_RESPONSE = "refresh_providers_snapshot_response";
const SNAPSHOT_UPDATE = "providers_snapshot_update";
const SNAPSHOT_RESPONSE = "get_providers_snapshot_response";

interface ProviderRemovalDaemonClient {
  connect(): Promise<void>;
  close(): Promise<void>;
  getDaemonConfig(): Promise<{ config: { pluginsEnabled?: boolean } }>;
  patchDaemonConfig(config: {
    providers?: Record<
      string,
      {
        extends: string;
        label: string;
        command?: string[];
        additionalModels?: { id: string; label: string }[];
      }
    >;
    removeProviders?: string[];
    pluginsEnabled?: boolean;
  }): Promise<unknown>;
  installDirectoryPlugin(path: string): Promise<unknown>;
  removePlugin(pluginId: string): Promise<void>;
  getProvidersSnapshot(): Promise<{
    entries: Array<{ provider: string; source?: "builtin" | "custom" }>;
  }>;
}

async function openCheckedProvider(page: Page): Promise<void> {
  await gotoAppShell(page);
  await openSettings(page);
  await openSettingsHost(page, getServerId());
  await openSettingsHostSection(page, getServerId(), "providers");
  await openProviderDetail(page, CHECKED_PROVIDER.name);
  await expectProviderStatus(page, "Available");
}

/** How far down the provider's detail this sits, which scrolling the page does not change. */
async function offsetInProviderDetail(page: Page, target: Locator): Promise<number> {
  await expect(target).toBeVisible();
  const detail = await page.getByTestId("provider-detail").boundingBox();
  const box = await target.boundingBox();
  if (!detail || !box) throw new Error("The provider detail is not on screen");
  return box.y - detail.y;
}

/** Scrolls the page holding the provider's detail as far down as it goes. */
async function scrollProviderDetailToEnd(page: Page): Promise<void> {
  const scroller = await scrollOwner(page.getByTestId("provider-detail"));
  const scrolled = await scroller.evaluate((element) => {
    // Set the property: React Native Web replaces `scrollTo` on a ScrollView's node.
    element.scrollTop = element.scrollHeight;
    return element.scrollTop;
  });
  expect(scrolled).toBeGreaterThan(0);
}

async function onScreenTop(target: Locator): Promise<number> {
  const box = await target.boundingBox();
  if (!box) throw new Error("The target is not on screen");
  return box.y;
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
  {
    name,
    consequence,
    choose = () => chooseProviderAction(page, "Remove"),
  }: {
    name: string;
    consequence: string;
    /** Picks Remove; the page header's menu by default. */
    choose?: () => Promise<void>;
  },
): Promise<Dialog> {
  let warning: Dialog | undefined;
  page.once("dialog", (dialog) => {
    warning = dialog;
    expect(dialog.message()).toContain(`Remove ${name}?`);
    expect(dialog.message()).toContain(consequence);
    void dialog.accept();
  });
  await choose();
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
  await expect(page.getByTestId("provider-menu")).toBeVisible();
}

async function exerciseProviderSettingsStack(page: Page) {
  await expectProviderSettingsVisible(page);

  await page.getByRole("button", { name: "Add model" }).click();
  await expect(page.getByTestId("add-custom-model-sheet")).toBeVisible({ timeout: 10_000 });
  await closeSheetByHeaderButton(page, "add-custom-model-sheet");
  await expect(page.getByPlaceholder("e.g. openai/gpt-5")).not.toBeVisible({ timeout: 10_000 });
  await expectProviderSettingsVisible(page);

  await chooseProviderAction(page, "Diagnostic report");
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
    await openProviderRegistry(page, "header");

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
      await chooseProviderAction(page, "Diagnostic report");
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

      await test.step("built-in provider offers no Remove", async () => {
        await openProviderDetail(page, "Claude");
        await expectProviderActions(page, { offers: ["Duplicate", "Docs"], withholds: ["Remove"] });
        await leaveProviderDetail(page);
      });

      await test.step("installs custom provider, checks install guide, and removes in-flight cleanly", async () => {
        await openProviderRegistry(page, "header");
        await installAcpCatalogProvider(page, CUSTOM_PROVIDER.name);
        await expectProviderInstalledInSettings(page, CUSTOM_PROVIDER.name);
        await expectProviderSource(client, "custom");

        await openProviderDetail(page, CUSTOM_PROVIDER.name);
        await expectInstallOpensGuide(page, CUSTOM_PROVIDER.installGuide);
        await expectProviderActions(page, {
          offers: ["Remove"],
          withholds: ["Duplicate", "Docs", "Rename", "Edit command", "Enable", "Disable"],
        });
        await watchForMissingNotice(page);
        gate.holdNextServerMessage(CONFIG_RESPONSE);
        await clickRemoveProviderAndAcceptWarning(page, {
          name: CUSTOM_PROVIDER.name,
          consequence: "This deletes the provider entry from config.json.",
        });
        await gate.waitForHeldServerMessage(CONFIG_RESPONSE);
        await expectProviderSource(client, undefined);
        // Until the removal is answered, the page keeps the provider and its status line says so.
        await expectProviderStatus(page, "Removing...");
        await expect(page.getByTestId("provider-menu")).toBeDisabled();
        await expect(page.getByTestId("provider-detail-title")).toHaveText(CUSTOM_PROVIDER.name);
        gate.releaseHeldServerMessage(CONFIG_RESPONSE);
        // Removing leaves the provider's page for the list, without first calling it missing.
        await expectProvidersListAlone(page);
        await expectMissingNoticeNeverShown(page);

        await expect(
          page.getByRole("button", {
            name: `${CUSTOM_PROVIDER.name} provider details`,
            exact: true,
          }),
        ).toHaveCount(0);
      });

      await test.step("says a provider removed elsewhere while its page is open isn't on this host", async () => {
        await openProviderRegistry(page, "list");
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
        await expectProviderActions(page, {
          offers: ["Duplicate"],
          withholds: ["Remove", "Rename", "Edit command"],
        });
        await leaveProviderDetail(page);

        // The provider survives a removeProviders patch pointed at it: the
        // plugin, not config.json, owns the definition.
        await client.patchDaemonConfig({ removeProviders: [PLUGIN_PROVIDER.id] });
        await expect(pluginProviderRow).toBeVisible();

        // Nor can a new provider take its ID, which the host holds but config does not. This name
        // makes that ID.
        await openCustomCommand(page, "header");
        await fillCustomCommand(page, { name: "Direct example", command: "my-agent --acp" });
        await createCustomCommandButton(page).click();
        await expectProviderPage(page, "Direct example");
        expect(await readConfiguredProvider(PLUGIN_PROVIDER.id)).toBeUndefined();
        expect(await readConfiguredProvider(`${PLUGIN_PROVIDER.id}-2`)).toMatchObject({
          label: "Direct example",
        });
      } finally {
        await client
          .patchDaemonConfig({ removeProviders: [`${PLUGIN_PROVIDER.id}-2`] })
          .catch(() => undefined);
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
    const gate = await installDaemonWebSocketGate(page);
    await gotoAppShell(page);
    await openSettings(page);
    await openSettingsHost(page, getServerId());
    await openSettingsHostSection(page, getServerId(), "providers");

    await test.step("offers no rename for a built-in provider", async () => {
      await openProviderDetail(page, "Claude");
      await expectProviderActions(page, { offers: ["Duplicate"], withholds: ["Rename"] });
      await expect(renamePencil(page, "Claude")).toHaveCount(0);
      await leaveProviderDetail(page);
    });

    await test.step("duplicates Claude with default settings and lands on it", async () => {
      await openDuplicateProvider(page, "header");
      await chooseProviderToCopy(page, "Codex");
      await chooseProviderToCopy(page, "Claude");
      await createDuplicate(page, { name: "Work" });
      expect(await readConfiguredProvider(INSTANCE_ID)).toEqual({
        extends: "claude",
        label: "Work",
      });
      await expect(page.getByTestId("provider-settings-form")).toBeVisible();
    });

    await test.step("copies the terminal sign-in command across Default, Custom and Managed", async () => {
      const mode = (name: string) => page.getByRole("button", { name, exact: true });
      await expect(mode("Default")).toHaveAttribute("aria-selected", "true");
      await expect(page.getByTestId("provider-sign-in-command")).toHaveText("claude auth login");
      await mode("Custom").click();
      await saveProviderText(page, { field: "Config folder", value: "/tmp/paseo-custom-login" });
      await expect(page.getByTestId("provider-sign-in-command")).toContainText(
        "/tmp/paseo-custom-login",
      );
      await mode("Managed").click();
      await saveProviderSettings(page);
      await expect(page.getByTestId("provider-sign-in-command")).toContainText(INSTANCE_ID);
      await expect(page.getByTestId("provider-sign-in-command")).toContainText("claude auth login");
      expect(await copySignInCommand(page)).toContain("claude auth login");
      await mode("Default").click();
      await saveProviderSettings(page);
      await expect(page.getByTestId("provider-sign-in-command")).toHaveText("claude auth login");
    });

    const installation = page.getByTestId("provider-installation");

    await test.step("keeps live host untouched while editing and drops/restores Installation on Save", async () => {
      await expect(installation).toBeVisible();
      await chooseProviderSetting(page, {
        field: "Credential source",
        current: "CLI login",
        next: "API key",
      });
      // Picking without Save keeps live host sections untouched.
      await expect(installation).toBeVisible();
      const toKey = holdHostConfigWrites(gate);
      await page.getByTestId("provider-settings-save").click();
      await expect(installation).toHaveCount(0);
      await toKey.waitForHeldRequest();
      toKey.release();
      toKey.remove();
      await expectProviderStatus(page, "Needs API key");

      await chooseProviderSetting(page, {
        field: "Credential source",
        current: "API key",
        next: "CLI login",
      });
      const toLogin = holdHostConfigWrites(gate);
      await page.getByTestId("provider-settings-save").click();
      await expect(installation).toBeVisible();
      await toLogin.waitForHeldRequest();
      toLogin.release();
      toLogin.remove();
      await expect(page.getByTestId("provider-status")).not.toContainText("Needs API key");
    });

    await test.step("preserves staged secret and Base URL across Rename before explicit Save", async () => {
      await expect(installation).toBeVisible();
      await chooseProviderSetting(page, {
        field: "Credential source",
        current: "CLI login",
        next: "API key",
      });
      const apiKey = page.getByRole("textbox", { name: "API key", exact: true });
      await apiKey.fill(INSTANCE_SECRET);
      await page
        .getByRole("textbox", { name: "Base URL", exact: true })
        .fill("https://api.z.ai/api/anthropic");
      await openRenameByPencil(page, "Work");
      await expectRenameFields(page, { name: "Work", description: "" });
      await fillRenameFields(page, { name: "Work account", description: "" });
      await saveRename(page);
      await expect(page.getByTestId("provider-detail-title")).toHaveText("Work account");
      await expect(apiKey).toHaveValue(INSTANCE_SECRET);
      expect(await readConfiguredProvider(INSTANCE_ID)).not.toHaveProperty("description");
    });

    await test.step("opens with the whole name selected, from the pencil and the menu", async () => {
      await openRenameByPencil(page, "Work account");
      await expectTypingReplacesName(page);
      await cancelRename(page);
      await openRenameByMenu(page);
      await expectTypingReplacesName(page);
      await cancelRename(page);
    });

    await test.step("changes nothing when the rename sheet is dismissed", async () => {
      const before = await readConfiguredProvider(INSTANCE_ID);
      await openRenameByMenu(page);
      await fillRenameFields(page, { name: "Dropped", description: "Dropped too" });
      await cancelRename(page);
      await openRenameByPencil(page, "Work account");
      await expectRenameFields(page, { name: "Work account", description: "" });
      await fillRenameFields(page, { name: "Dropped", description: "Dropped too" });
      await page.keyboard.press("Escape");
      await expect(page.getByRole("textbox", { name: "Name", exact: true })).toHaveCount(0);
      await expect(page.getByTestId("provider-detail-title")).toHaveText("Work account");
      expect(await readConfiguredProvider(INSTANCE_ID)).toEqual(before);
    });

    await test.step("renames from the menu, saving both fields at once", async () => {
      await openRenameByMenu(page);
      await fillRenameFields(page, {
        name: "Client account",
        description: "Use for client repositories",
      });
      await saveRename(page);
      await expect(page.getByTestId("provider-detail-title")).toHaveText("Client account");
      await expect
        .poll(() => readConfiguredProvider(INSTANCE_ID))
        .toMatchObject({ label: "Client account", description: "Use for client repositories" });
    });

    await test.step("saves key, source, and Base URL together, keeping the key out of config.json", async () => {
      await saveProviderSettings(page);

      await expect(page.getByRole("button", { name: "Clear API key", exact: true })).toBeEnabled();
      await expect(page.getByRole("textbox", { name: "API key", exact: true })).toHaveValue("");
      await expect(page.getByTestId("provider-sign-in-command")).toHaveCount(0);
      await expect(installation).toBeVisible();
      await expect
        .poll(() => readConfiguredProvider(INSTANCE_ID))
        .toMatchObject({
          label: "Client account",
          instanceSettings: {
            credentialSource: "api_key",
            baseUrl: "https://api.z.ai/api/anthropic",
          },
        });
      expect(await readHomeFile("config.json")).not.toContain(INSTANCE_SECRET);
      expect(await readHomeFile("provider-secrets.json")).toBe("");
      await page.getByRole("button", { name: "Managed", exact: true }).click();
      await saveProviderSettings(page);
      await expect
        .poll(() => readConfiguredProvider(INSTANCE_ID))
        .toMatchObject({
          instanceSettings: {
            configDir: { mode: "managed" },
            credentialSource: "api_key",
            baseUrl: "https://api.z.ai/api/anthropic",
          },
        });
      expect(await readHomeFile("config.json")).not.toContain(INSTANCE_SECRET);
    });

    await test.step("guards unsaved edits on leave and ignores clicking the open provider row", async () => {
      const baseUrl = page.getByRole("textbox", { name: "Base URL", exact: true });
      await baseUrl.fill("https://unsaved.test");
      await expect(page.getByTestId("provider-settings-save")).toBeEnabled();

      const dialogs: string[] = [];
      const dismiss = (d: Dialog) => void (dialogs.push(d.message()), d.dismiss());
      page.on("dialog", dismiss);
      try {
        await providerListRow(page, "Client account").click();
        await expect(baseUrl).toHaveValue("https://unsaved.test");
        expect(dialogs).toEqual([]);

        await page.getByTestId("provider-detail-back").click();
        await expect.poll(() => dialogs.length).toBe(1);
        expect(dialogs[0]).toContain("Discard changes?");
        await expect(baseUrl).toHaveValue("https://unsaved.test");
      } finally {
        page.off("dialog", dismiss);
      }

      page.once("dialog", (d) => void d.accept());
      await page.getByTestId("provider-detail-back").click();
      await expectProvidersListAlone(page);
      await openProviderDetail(page, "Client account");
      await expect(baseUrl).toHaveValue("https://api.z.ai/api/anthropic");
    });

    await test.step("adds, edits and removes environment variables", async () => {
      const proxy = { name: "HTTPS_PROXY", value: "http://proxy.example.test:8080" };
      const zone = { name: "ZONE", value: "us" };
      await addVariable(page, proxy);
      await addVariable(page, { name: "REGION", value: "eu" });
      await editVariable(page, "REGION", zone);
      await expectNoVariable(page, "REGION");
      await removeVariable(page, proxy.name);
      await expect
        .poll(() => readConfiguredProvider(INSTANCE_ID))
        .toHaveProperty("env", { ZONE: "us" });
      // A browser that reports no network still reaches a daemon on this machine.
      await page.evaluate(() => window.dispatchEvent(new Event("offline")));
      await addVariable(page, proxy);
      await removeVariable(page, zone.name);
      await addVariable(page, zone);
      await page.evaluate(() => window.dispatchEvent(new Event("online")));

      await page.reload();

      await expectVariable(page, zone);
      await expectVariable(page, proxy);
      const configured = await readConfiguredProvider(INSTANCE_ID);
      expect(configured).toHaveProperty("env", { ZONE: "us", HTTPS_PROXY: proxy.value });
      expect(configured).toMatchObject({
        label: "Client account",
        instanceSettings: { credentialSource: "api_key" },
      });
    });

    await test.step("shows the new name on the list's row and keeps both fields", async () => {
      await leaveProviderDetail(page);
      await openProviderDetail(page, "Client account");
      await openRenameByPencil(page, "Client account");
      await expectRenameFields(page, {
        name: "Client account",
        description: "Use for client repositories",
      });
      await cancelRename(page);
    });

    await test.step("deletes it with its saved key", async () => {
      await clickRemoveProviderAndAcceptWarning(page, {
        name: "Client account",
        consequence: "any folder Paseo manages",
      });
      await expectProvidersListAlone(page);
      await expect(
        page.getByRole("button", { name: "Client account provider details", exact: true }),
      ).toHaveCount(0);
      expect(await readConfiguredProvider(INSTANCE_ID)).toBeUndefined();
      expect(await readHomeFile("provider-secrets.json")).toBe("");
    });
  } finally {
    await client.patchDaemonConfig({ removeProviders: [INSTANCE_ID] }).catch(() => undefined);
    await client.close().catch(() => undefined);
  }
});

test("adds a custom command provider, runs an agent on it and replaces its command", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const gate = await installDaemonWebSocketGate(page);
  const workspace = await seedWorkspace({ repoPrefix: "custom-command-" });
  // The space in these paths is what the quotes are for.
  const firstLog = path.join(workspace.repoPath, "first runs.log");
  const secondLog = path.join(workspace.repoPath, "second runs.log");
  const first = echoAgentCommand(firstLog);
  const second = echoAgentCommand(secondLog);
  const firstRuns = () => readFile(firstLog, "utf8");
  // The command Advanced shows, then that text with the second log's name in it.
  let shown = "";
  let edited = "";
  const startAgent = async (prompt: string) => {
    const agent = await workspace.client.createAgent({
      provider: CUSTOM_COMMAND_ID,
      cwd: workspace.repoPath,
      workspaceId: workspace.workspaceId,
      title: prompt,
      initialPrompt: prompt,
    });
    await openAgentRoute(page, { workspaceId: workspace.workspaceId, agentId: agent.id });
    await expect(page.getByText(`echo: ${prompt}`, { exact: true })).toBeVisible({
      timeout: 30_000,
    });
  };
  const commandProblems = (typed: string) => [
    [`${typed} "--acp`, "Close the quote"],
    [`${typed} ""`, "Remove the empty quotes"],
    ["~/bin/my-agent --acp", "Use the full path. ~ is not expanded"],
    ["API_KEY=abc my-agent", "Start with the program, not NAME=value"],
  ];
  let writes = 0;
  gate.routeClientRequests((request) => {
    if (request.type === "set_daemon_config_request") writes += 1;
    return null;
  }, "");
  try {
    await gotoAppShell(page);
    await openSettings(page);
    await openSettingsHost(page, getServerId());
    await openSettingsHostSection(page, getServerId(), "providers");
    await expect(page.getByTestId("provider-row-claude")).toBeVisible();
    const listed = await readListedProviders(page);

    await test.step("asks for a name and a command before it can add", async () => {
      await openCustomCommand(page, "header");
      await expect(createCustomCommandButton(page)).toBeDisabled();
      await fillCustomCommand(page, { name: "My agent", command: "   " });
      await expect(createCustomCommandButton(page)).toBeDisabled();
    });

    await test.step("says what is wrong with a command and writes nothing", async () => {
      for (const [command, problem] of commandProblems(first.typed)) {
        await fillCustomCommand(page, { command });
        await createCustomCommandButton(page).click();
        await expect(page.getByText(problem, { exact: true })).toBeVisible();
      }
      expect(writes).toBe(0);
    });

    await test.step("adds the provider and opens its page", async () => {
      await fillCustomCommand(page, { command: first.typed });
      await createCustomCommandButton(page).click();
      await expectProviderPage(page, "My agent");
      expect(await readConfiguredProvider(CUSTOM_COMMAND_ID)).toEqual({
        extends: "acp",
        label: "My agent",
        command: first.argv,
      });
      await expectProviderActions(page, {
        offers: ["Rename", "Edit command", "Remove"],
        withholds: ["Duplicate"],
      });
    });

    await test.step("shows the command with the quotes it needs", async () => {
      await expect(shownCommand(page)).toContainText(`"${firstLog}"`);
      shown = await shownCommand(page).innerText();
      edited = shown.replace("first runs.log", "second runs.log");
    });

    await test.step("lists it after the providers that were there", async () => {
      await leaveProviderDetail(page);
      await expect.poll(() => readListedProviders(page)).toEqual([...listed, CUSTOM_COMMAND_ID]);
    });

    await test.step("renames it, on its page and in the list", async () => {
      await openProviderDetail(page, "My agent");
      await openRenameByPencil(page, "My agent");
      await fillRenameFields(page, { name: "My helper", description: "" });
      await saveRename(page);
      await expectProviderPage(page, "My helper");
      await leaveProviderDetail(page);
      await expect(providerListRow(page, "My helper")).toBeVisible();
      await openProviderDetail(page, "My helper");
    });

    await test.step("starts an agent on it", async () => {
      await startAgent("hello");
      await gotoProviderPage(page, getServerId(), CUSTOM_COMMAND_ID);
      await expectProviderPage(page, "My helper");
    });

    await test.step("opens Edit command on the command as Advanced writes it", async () => {
      const sheet = await openEditCommand(page);
      await expect(launchCommandField(sheet)).toHaveValue(shown);
      await expect(saveCommandButton(page)).toBeDisabled();
      await launchCommandField(sheet).fill("   ");
      await expect(saveCommandButton(page)).toBeDisabled();
    });

    await test.step("refuses what Add provider refuses, and writes nothing", async () => {
      const sheet = editCommandSheet(page);
      const writesBefore = writes;
      for (const [command, problem] of commandProblems(edited)) {
        await launchCommandField(sheet).fill(command);
        await saveCommandButton(page).click();
        await expect(sheet.getByText(problem, { exact: true })).toBeVisible();
        await expect(launchCommandField(sheet)).toHaveValue(command);
      }
      expect(writes).toBe(writesBefore);
      await launchCommandField(sheet).fill(edited);
      await expect(sheet.getByText("Start with the program")).toHaveCount(0);
      await cancelEditCommand(page);
      expect(await readConfiguredProvider(CUSTOM_COMMAND_ID)).toMatchObject({
        command: first.argv,
      });
    });

    await test.step("says why a save failed, until the command changes", async () => {
      const refusal = gate.routeClientRequests(
        (request) => (request.type === "set_daemon_config_request" ? "refuse" : null),
        "Command not saved",
      );
      const sheet = await openEditCommand(page);
      await launchCommandField(sheet).fill(edited);
      await saveCommandButton(page).click();
      await expect(sheet.getByText("Command not saved")).toBeVisible();
      await expect(launchCommandField(sheet)).toHaveValue(edited);
      await launchCommandField(sheet).fill(`${edited} --verbose`);
      await expect(sheet.getByText("Command not saved")).toHaveCount(0);
      refusal.remove();
      await cancelEditCommand(page);
    });

    await test.step("stays open while it saves", async () => {
      const sheet = await openEditCommand(page);
      await launchCommandField(sheet).fill(edited);
      gate.holdNextServerMessage(CONFIG_RESPONSE);
      await saveCommandButton(page).click();
      await gate.waitForHeldServerMessage(CONFIG_RESPONSE);
      await expect(cancelCommandButton(page)).toBeDisabled();
      await expect(saveCommandButton(page)).toBeDisabled();
      await expect(launchCommandField(sheet)).not.toBeEditable();
      await page.keyboard.press("Escape");
      await expect(launchCommandField(sheet)).toHaveValue(edited);
      gate.releaseHeldServerMessage(CONFIG_RESPONSE);
      await expect(editCommandSheet(page)).toHaveCount(0);
    });

    await test.step("shows the new command", async () => {
      await expect(shownCommand(page)).toHaveText(edited);
      expect(await readConfiguredProvider(CUSTOM_COMMAND_ID)).toEqual({
        extends: "acp",
        label: "My helper",
        command: second.argv,
      });
    });

    await test.step("runs the new command for the next agent", async () => {
      const runsBefore = await firstRuns();
      await startAgent("again");
      expect(await readFile(secondLog, "utf8")).not.toBe("");
      expect(await firstRuns()).toBe(runsBefore);
    });
  } finally {
    await workspace.client
      .patchDaemonConfig({ removeProviders: [CUSTOM_COMMAND_ID] })
      .catch(() => undefined);
    await workspace.cleanup();
  }
});

test("acts on a provider from the menu on its row in the list", async ({ page }) => {
  test.setTimeout(120_000);
  const client = await connectDaemonClient<ProviderRemovalDaemonClient>({
    clientIdPrefix: "provider-row-menu-e2e",
  });
  try {
    await client.patchDaemonConfig({
      providers: {
        [ROW_CUSTOM.id]: {
          extends: "acp",
          label: ROW_CUSTOM.name,
          command: [ROW_CUSTOM.command],
        },
      },
    });
    const gate = await installDaemonWebSocketGate(page);
    await page.setViewportSize(SPLIT_WINDOW);
    await openProviders(page);

    await test.step("shows the button on the row pointed at", async () => {
      await expectRowMenuHidden(page, "Claude");
      await providerListRow(page, "Claude").hover();
      await expectRowMenuShown(page, "Claude");
      await expectRowMenuHidden(page, "Codex");
      await page.mouse.move(0, 0);
      await expectRowMenuHidden(page, "Claude");
    });

    await test.step("keeps it while its menu is open", async () => {
      await openRowMenu(page, "Claude");
      await page.getByRole("menuitem", { name: "Check again", exact: true }).hover();
      await expectRowMenuShown(page, "Claude");
      await page.keyboard.press("Escape");
      await expect(page.getByRole("menuitem")).toHaveCount(0);
      await expectProvidersListAlone(page);
    });

    await test.step("lets go of the row when the menu is closed away from it", async () => {
      await openRowMenu(page, "Claude");
      await page.mouse.click(0, 0);
      await expect(page.getByRole("menuitem")).toHaveCount(0);
      await expectRowMenuHidden(page, "Claude");
    });

    await test.step("shows it to the keyboard, and not to a row left by the mouse", async () => {
      await providerListRow(page, "Claude").click();
      await expectProviderBesideList(page, { id: "claude", name: "Claude" });
      await page.mouse.move(0, 0);
      await expectRowMenuHidden(page, "Claude");

      await providerListRow(page, "Codex").focus();
      await page.keyboard.press("Tab");
      await expect(dragHandle(page, "Codex")).toBeFocused();
      await expectDragHandleShown(page, "Codex");
      await page.keyboard.press("Tab");
      await expect(rowMenuButton(page, "Codex")).toBeFocused();
      await expectRowMenuShown(page, "Codex");
      await page.keyboard.press("Shift+Tab");
      await expect(dragHandle(page, "Codex")).toBeFocused();
      await page.keyboard.press("Shift+Tab");
      await expect(providerListRow(page, "Codex")).toBeFocused();
      await expectRowMenuShown(page, "Codex");
      await providerListRow(page, "Codex").blur();
      await expectRowMenuHidden(page, "Codex");
    });

    await test.step("lists what the page's header lists, for a built-in provider", async () => {
      const items = await readRowMenuItems(page, "Claude");
      expect(items).toEqual(await readHeaderMenuItems(page));
      expect(items).toContain("Duplicate");
      expect(items).not.toContain("Remove");
      expect(items).not.toContain("Edit command");
    });

    await test.step("lists what the page's header lists, for a custom command", async () => {
      await providerListRow(page, ROW_CUSTOM.name).click();
      await expectProviderBesideList(page, ROW_CUSTOM);
      const items = await readRowMenuItems(page, ROW_CUSTOM.name);
      expect(items).toEqual(await readHeaderMenuItems(page));
      expect(items).toEqual(expect.arrayContaining(["Rename", "Edit command", "Remove"]));
    });

    await test.step("edits one provider's command over another's page", async () => {
      await providerListRow(page, "Claude").click();
      await chooseRowAction(page, ROW_CUSTOM.name, "Edit command");
      await expect(launchCommandField(editCommandSheet(page))).toHaveValue(ROW_CUSTOM.command);
      await cancelEditCommand(page);
      await expectProviderBesideList(page, { id: "claude", name: "Claude" });
    });

    await test.step("opens one provider's diagnostic over another's page", async () => {
      await providerListRow(page, "Claude").click();
      await chooseRowAction(page, ROW_CUSTOM.name, "Diagnostic report");
      const sheet = page.getByTestId("provider-diagnostic-sheet");
      await expect(sheet).toContainText(ROW_CUSTOM.command);
      await closeSheetByHeaderButton(page, "provider-diagnostic-sheet");
      await expectProviderBesideList(page, { id: "claude", name: "Claude" });
    });

    await test.step("says on the row and the page beside it that Check again is running", async () => {
      await providerListRow(page, MOCK.name).click();
      await expectProviderBesideList(page, MOCK);
      gate.holdNextServerMessage(REFRESH_RESPONSE);
      await chooseRowAction(page, MOCK.name, "Check again");
      await gate.waitForHeldServerMessage(REFRESH_RESPONSE);
      await expect(providerRowText(page, MOCK.id)).toContainText("Checking...");
      await expect(providerRowText(page, "claude")).not.toContainText("Checking...");
      await expect(page.getByTestId("provider-refresh")).toHaveAccessibleName("Refreshing...");
      gate.releaseHeldServerMessage(REFRESH_RESPONSE);
      await expect(providerRowText(page, MOCK.id)).not.toContainText("Checking...");
      await expect(page.getByTestId("provider-refresh")).toHaveAccessibleName("Refresh");
    });

    await test.step("holds the page's Enable while the row's switch is being saved", async () => {
      gate.holdNextServerMessage(CONFIG_RESPONSE);
      await providerRowSwitch(page, MOCK.name).click();
      await gate.waitForHeldServerMessage(CONFIG_RESPONSE);
      await expectProviderActionDisabled(page, "Enable");
      gate.releaseHeldServerMessage(CONFIG_RESPONSE);
      await expect(providerRowSwitch(page, MOCK.name)).toBeEnabled();
      await chooseProviderAction(page, "Enable");
      await expect(providerRowSwitch(page, MOCK.name)).toBeChecked();
      await expectProviderActionEnabled(page, "Disable");
    });

    await test.step("duplicates from a row and opens the copy beside the list", async () => {
      await chooseRowAction(page, "Codex", "Duplicate");
      await createDuplicate(page, { name: ROW_COPY.name });
      await expectProviderBesideList(page, ROW_COPY);
      expect(await readConfiguredProvider(ROW_COPY.id)).toEqual({
        extends: "codex",
        label: ROW_COPY.name,
      });
      const items = await readRowMenuItems(page, ROW_COPY.name);
      expect(items).toEqual(await readHeaderMenuItems(page));
      expect(items).toEqual(expect.arrayContaining(["Rename", "Remove"]));
      expect(items).not.toContain("Edit command");
    });

    await test.step("renames from the row, on the row and the page", async () => {
      await chooseRowAction(page, ROW_COPY.name, "Rename");
      await fillRenameFields(page, { name: ROW_RENAMED.name, description: "" });
      await saveRename(page);
      await expectProviderBesideList(page, ROW_RENAMED);
    });

    await test.step("removes another provider, whose row no longer opens it", async () => {
      // The row stays listed until the host tells the list.
      gate.holdNextServerMessage(SNAPSHOT_UPDATE);
      gate.holdNextServerMessage(CONFIG_RESPONSE);
      await clickRemoveProviderAndAcceptWarning(page, {
        name: ROW_CUSTOM.name,
        consequence: "This deletes the provider entry from config.json.",
        choose: () => chooseRowAction(page, ROW_CUSTOM.name, "Remove"),
      });
      await gate.waitForHeldServerMessage(CONFIG_RESPONSE);
      await providerListRow(page, ROW_CUSTOM.name).click();
      gate.releaseHeldServerMessage(CONFIG_RESPONSE);
      await expect(providerListRow(page, ROW_CUSTOM.name)).toHaveCount(0);
      await expectProviderBesideList(page, ROW_RENAMED);
      await gate.waitForHeldServerMessage(SNAPSHOT_UPDATE);
      gate.releaseHeldServerMessage(SNAPSHOT_UPDATE);
    });

    await test.step("removes the open provider and closes its page", async () => {
      await watchForMissingNotice(page);
      // The host can answer a Remove before it has told the list. Neither that news nor another
      // read of the list arrives here, so the answer alone has to take the provider out.
      gate.holdNextServerMessage(SNAPSHOT_UPDATE);
      gate.setServerMessageSuppressed(SNAPSHOT_RESPONSE, true);
      gate.holdNextServerMessage(CONFIG_RESPONSE);
      await clickRemoveProviderAndAcceptWarning(page, {
        name: ROW_RENAMED.name,
        consequence: "any folder Paseo manages",
        choose: () => chooseRowAction(page, ROW_RENAMED.name, "Remove"),
      });
      await gate.waitForHeldServerMessage(CONFIG_RESPONSE);
      await expect.poll(() => readConfiguredProvider(ROW_COPY.id)).toBeUndefined();
      // The page holds the provider until the host answers, as for a Remove of its own.
      await expectProviderStatus(page, "Removing...");
      await expect(page.getByTestId("provider-menu")).toBeDisabled();
      gate.releaseHeldServerMessage(CONFIG_RESPONSE);
      await expectProvidersListAlone(page);
      await expect(providerListRow(page, ROW_RENAMED.name)).toHaveCount(0);
      await gate.waitForHeldServerMessage(SNAPSHOT_UPDATE);
      gate.releaseHeldServerMessage(SNAPSHOT_UPDATE);
      gate.setServerMessageSuppressed(SNAPSHOT_RESPONSE, false);
      await expectMissingNoticeNeverShown(page);
    });
  } finally {
    await client
      .patchDaemonConfig({ removeProviders: [ROW_CUSTOM.id, ROW_COPY.id] })
      .catch(() => undefined);
    await client.close().catch(() => undefined);
  }
});

test.describe("enabling and Remove, when the host is slow or says no", () => {
  const PROVIDER = { id: "polish-custom", name: "Polish custom" };
  const REFUSAL = "The config file is read-only";
  const WRITE = "set_daemon_config_request";

  let seeded: Awaited<ReturnType<typeof seedModelProvider>>;

  test.beforeEach(async () => {
    seeded = await seedModelProvider({ id: PROVIDER.id, label: PROVIDER.name, models: [] });
  });

  test.afterEach(async () => {
    await seeded.restore();
  });

  test("turns under the press, from the row's switch and from the page's menu", async ({
    page,
  }) => {
    const gate = await installDaemonWebSocketGate(page);
    await page.setViewportSize(SPLIT_WINDOW);
    await openProviders(page);
    await openProviderDetail(page, PROVIDER.name);
    const row = providerRowSwitch(page, PROVIDER.name);

    for (const { press, enabled, next } of [
      { press: () => row.click(), enabled: false, next: "Enable" },
      { press: () => chooseProviderAction(page, "Enable"), enabled: true, next: "Disable" },
    ]) {
      gate.holdNextClientRequest(WRITE);
      await press();
      await gate.waitForHeldClientRequest();
      await expect(row).toBeChecked({ checked: enabled });
      await expect(row).toBeDisabled();
      await expectProviderActionDisabled(page, next);
      const drawn = await watchSwitch(row);
      gate.releaseHeldClientRequest();
      await expect(row).toBeEnabled();
      await expectProviderActionEnabled(page, next);
      // The answer keeps the value the press drew, with no frame of the old one.
      expect(await drawn()).toEqual([String(enabled)]);
    }
  });

  test("turns back and says why when the host refuses", async ({ page }) => {
    const gate = await installDaemonWebSocketGate(page);
    await page.setViewportSize(SPLIT_WINDOW);
    await openProviders(page);
    await openProviderDetail(page, PROVIDER.name);
    const row = providerRowSwitch(page, PROVIDER.name);

    gate.holdNextClientRequest(WRITE);
    await chooseProviderAction(page, "Disable");
    await gate.waitForHeldClientRequest();
    await expect(row).not.toBeChecked();
    gate.refuseHeldClientRequest(REFUSAL);

    await expect(page.getByTestId("app-toast-message")).toContainText(REFUSAL);
    await expect(row).toBeChecked();
    await expect(row).toBeEnabled();
    await expectProviderActionEnabled(page, "Disable");
  });

  test("says why a Remove was refused and keeps the provider", async ({ page }) => {
    const gate = await installDaemonWebSocketGate(page);
    await openProviders(page);
    await expect(providerListRow(page, PROVIDER.name)).toBeVisible();

    refuseNextConfigWrite(gate, REFUSAL);
    await clickRemoveProviderAndAcceptWarning(page, {
      name: PROVIDER.name,
      consequence: "any folder Paseo manages",
      choose: () => chooseRowAction(page, PROVIDER.name, "Remove"),
    });

    await expect(page.getByTestId("app-toast-message")).toContainText(REFUSAL);
    await expect(providerListRow(page, PROVIDER.name)).toBeVisible();
  });
});

test.describe("reordering providers by dragging their rows", () => {
  let seeded: Awaited<ReturnType<typeof seedReorderableProviders>>;

  test.beforeEach(async () => {
    seeded = await seedReorderableProviders([...DRAGGABLE]);
  });

  test.afterEach(async () => {
    await seeded.restore();
  });

  test("moves a provider up and down, one write a drop, everywhere providers are listed", async ({
    page,
    withWorkspace,
  }) => {
    test.setTimeout(180_000);
    const gate = await installDaemonWebSocketGate(page);
    const writes = recordConfigWrites(gate);
    await page.setViewportSize(PAGES_WINDOW);
    const workspace = await withWorkspace({ prefix: "provider-order-" });
    await gotoWorkspace(page, workspace.workspaceId);
    await clickNewChat(page);
    await expectComposerVisible(page);
    await openModelPicker(page);
    await expectPickerProviderOrder(page, [...DRAGGABLE]);
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("model-picker")).toHaveCount(0);

    await openSettings(page);
    await openSettingsHostSection(page, getServerId(), "providers");
    const [alpha, , charlie] = DRAGGABLE;
    await expect(providerListRow(page, charlie.name)).toBeVisible();
    const registered = await listedProviderNames(page);
    const top = registered[0]!;
    const raised = movedTo(registered, charlie.name, top);

    await test.step("shows the handle on the row pointed at", async () => {
      await expectDragHandleHidden(page, charlie.name);
      await providerListRow(page, charlie.name).hover();
      await expectDragHandleShown(page, charlie.name);
      await expectDragHandleHidden(page, alpha.name);
    });

    await test.step("shows the new order on drop, before the host answers", async () => {
      gate.holdNextClientRequest("set_daemon_config_request");
      await dragProvider(page, charlie.name, top);
      await gate.waitForHeldClientRequest();
      await expectListedOrder(page, raised);
      gate.releaseHeldClientRequest();
      await seeded.expectSavedPlace(charlie.id, raised.indexOf(charlie.name));
      await expectListedOrder(page, raised);
    });

    await test.step("writes every provider's place in one write", async () => {
      const ids = await readListedProviders(page);
      expect(writes).toEqual([placesOf(ids)]);
    });

    const lowered = movedTo(raised, charlie.name, alpha.name);
    await test.step("drags it back down", async () => {
      await dragProvider(page, charlie.name, alpha.name);
      await expectListedOrder(page, lowered);
      await expectConfigWrites(writes, 2);
    });

    await test.step("lists the model picker in the same order", async () => {
      await dragProvider(page, charlie.name, top);
      await expectConfigWrites(writes, 3);
      await leaveSettings(page);
      await openModelPicker(page);
      await expectPickerProviderOrder(page, [charlie, DRAGGABLE[0], DRAGGABLE[1]]);
      await page.keyboard.press("Escape");
    });

    await test.step("keeps the order through a reload", async () => {
      await page.reload();
      await openProviders(page);
      await expectListedOrder(page, raised);
    });
  });

  test("keeps the open provider page and its selection through a drag", async ({ page }) => {
    await page.setViewportSize(SPLIT_WINDOW);
    await openProviders(page);
    const codex = { id: "codex", name: "Codex" };
    await providerListRow(page, codex.name).click();
    await expectProviderBesideList(page, codex);
    const registered = await listedProviderNames(page);

    await dragProvider(page, "Claude", codex.name);
    const passed = movedTo(registered, "Claude", codex.name);
    await expectListedOrder(page, passed);
    await expectProviderBesideList(page, codex);

    await dragProvider(page, codex.name, DRAGGABLE[2].name);
    const lowered = movedTo(passed, codex.name, DRAGGABLE[2].name);
    await expectListedOrder(page, lowered);
    await expectProviderBesideList(page, codex);
    await seeded.expectSavedPlace(codex.id, lowered.indexOf(codex.name));
  });

  test("offers no handle on a host that does not apply a provider order", async ({ page }) => {
    await stripServerFeature(page, { port: getE2EDaemonPort(), feature: "providerOrder" });
    await openProviders(page);
    await providerListRow(page, "Claude").hover();
    await expectRowMenuShown(page, "Claude");
    await expect(dragHandles(page)).toHaveCount(0);
  });

  test("puts the list back and says why when the host refuses the write", async ({ page }) => {
    const gate = await installDaemonWebSocketGate(page);
    await openProviders(page);
    await expect(providerListRow(page, DRAGGABLE[2].name)).toBeVisible();
    const registered = await listedProviderNames(page);

    refuseNextConfigWrite(gate, "The config file is read-only");
    await dragProvider(page, DRAGGABLE[2].name, "Claude");
    await expect(page.getByText("The config file is read-only")).toBeVisible();
    await expectListedOrder(page, registered);

    await dragProvider(page, DRAGGABLE[2].name, "Claude");
    const raised = movedTo(registered, DRAGGABLE[2].name, "Claude");
    await expectListedOrder(page, raised);
    await seeded.expectSavedPlace(DRAGGABLE[2].id, raised.indexOf(DRAGGABLE[2].name));
  });

  test("reorders the others around a provider whose ID the config cannot hold", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await withPluginProvider(DOTTED_PROVIDER, async () => {
      const gate = await installDaemonWebSocketGate(page);
      const writes = recordConfigWrites(gate);
      await openProviders(page);
      await expect(providerListRow(page, DOTTED_PROVIDER.name)).toBeVisible();
      const registered = await listedProviderNames(page);
      const raised = movedTo(registered, DRAGGABLE[2].name, "Claude");

      await dragProvider(page, DRAGGABLE[2].name, "Claude");
      await expectConfigWrites(writes, 1);
      expect(Object.keys(writes[0]!)).not.toContain(DOTTED_PROVIDER.id);

      // The host lists it after every provider that has a place.
      const kept = listedLast(raised, DOTTED_PROVIDER.name);
      await expectListedOrder(page, kept);
      await page.reload();
      await openProviders(page);
      await expectListedOrder(page, kept);
    });
  });
});

test.describe("reordering providers by touch at 390", () => {
  test.use({ viewport: MOBILE_VIEWPORT, hasTouch: true, isMobile: true });

  test("shows the handle on every row and drags by it", async ({ page }) => {
    const seeded = await seedReorderableProviders([...DRAGGABLE]);
    try {
      await gotoAppShell(page);
      await page.goto(buildSettingsHostSectionRoute(getServerId(), "providers"));
      await expectDragHandleShown(page, "Claude");
      await expectRowMenuShown(page, "Claude");
      const registered = await listedProviderNames(page);

      await touchDragProvider(page, "Claude", "Codex");

      const passed = movedTo(registered, "Claude", "Codex");
      await expectListedOrder(page, passed);
      await expectProvidersListAlone(page);
      await seeded.expectSavedPlace("claude", passed.indexOf("Claude"));
    } finally {
      await seeded.restore();
    }
  });
});

test.describe("the menu on a provider's row, by touch at 390", () => {
  test.use({ viewport: MOBILE_VIEWPORT, hasTouch: true, isMobile: true });

  test("is always shown and opens without opening the provider", async ({ page }) => {
    await gotoAppShell(page);
    await page.goto(buildSettingsHostSectionRoute(getServerId(), "providers"));
    await expectRowMenuShown(page, "Claude");
    await expectRowMenuShown(page, "Codex");

    await rowMenuButton(page, "Claude").tap();
    await expect(page.getByRole("menuitem", { name: "Duplicate", exact: true })).toBeVisible();
    await tapSheetBackdrop(page);
    await expectNoSheetOpen(page);
    await expectProvidersListAlone(page);
  });
});

test("Create never writes onto a provider that exists", async ({ page }) => {
  test.setTimeout(120_000);
  const gate = await installDaemonWebSocketGate(page);
  const otherDevice = await connectDaemonClient<ProviderRemovalDaemonClient>({
    clientIdPrefix: "provider-collision-e2e",
  });
  // An earlier journey may have left settings on the built-in; nothing here may change them.
  const builtIn = await readConfiguredProvider("claude");
  const fillCopy = async (name: string) => {
    await openDuplicateProvider(page, "header");
    await chooseProviderToCopy(page, "Claude");
    await page
      .getByTestId("duplicate-provider-form")
      .getByRole("textbox", { name: "Name", exact: true })
      .fill(name);
  };
  const fillCommand = async (name: string) => {
    await openCustomCommand(page, "header");
    await fillCustomCommand(page, { name, command: "my-agent --acp" });
  };
  const findJunie = async () => {
    await openProviderRegistry(page, "header");
    await findAcpCatalogProvider(page, "Junie");
  };
  const create = page.getByTestId("instance-create");
  const addJunie = page.getByRole("button", { name: "Add Junie", exact: true });
  // What another device does never reaches this app's list while it is not listening.
  const stopListening = (stopped: boolean) => {
    gate.setServerMessageSuppressed("status", stopped);
    gate.setServerMessageSuppressed("providers_snapshot_update", stopped);
  };
  try {
    await gotoAppShell(page);
    await openSettings(page);
    await openSettingsHost(page, getServerId());
    await openSettingsHostSection(page, getServerId(), "providers");
    await expect(page.getByTestId("provider-row-claude")).toBeVisible();

    await test.step("a custom command named after a built-in gets its own ID", async () => {
      await fillCommand("Claude");
      await createCustomCommandButton(page).click();
      await expectProviderPage(page, "Claude");
      expect(await readConfiguredProvider("claude")).toEqual(builtIn);
      expect(await readConfiguredProvider("claude-2")).toMatchObject({ extends: "acp" });
      await leaveProviderDetail(page);
    });

    await test.step("a copy named after a built-in gets its own ID", async () => {
      await openDuplicateProvider(page, "header");
      await chooseProviderToCopy(page, "Claude");
      await createDuplicate(page, { name: "Claude" });
      expect(await readConfiguredProvider("claude")).toEqual(builtIn);
      expect(await readConfiguredProvider("claude-3")).toEqual({
        extends: "claude",
        label: "Claude",
      });
      await leaveProviderDetail(page);
    });

    await test.step("adds nothing while the host cannot say what it holds", async () => {
      for (const asked of ["get_daemon_config_request", "get_providers_snapshot_request"]) {
        for (const [fill, submit] of [
          [() => fillCopy("Refused"), create],
          [findJunie, addJunie],
          [() => fillCommand("Refused"), createCustomCommandButton(page)],
        ] as const) {
          await fill();
          const refusal = gate.routeClientRequests(
            (request) => (request.type === asked ? "refuse" : null),
            `Cannot answer ${asked}`,
          );
          await submit.click();
          await expect(page.getByText(`Cannot answer ${asked}`).last()).toBeVisible();
          refusal.remove();
          await closeAddProvider(page);
        }
      }
      expect(await readConfiguredProvider("claude-refused")).toBeUndefined();
      expect(await readConfiguredProvider("junie")).toBeUndefined();
      expect(await readConfiguredProvider("refused")).toBeUndefined();
    });

    await test.step("a custom command leaves alone one another device added a moment earlier", async () => {
      const theirs = { extends: "acp", label: "Their agent", command: ["their-agent"] };
      await fillCommand("My agent");
      stopListening(true);
      await otherDevice.patchDaemonConfig({ providers: { [CUSTOM_COMMAND_ID]: theirs } });
      await createCustomCommandButton(page).click();
      stopListening(false);
      await expect
        .poll(() => readConfiguredProvider(`${CUSTOM_COMMAND_ID}-2`))
        .toMatchObject({ label: "My agent" });
      expect(await readConfiguredProvider(CUSTOM_COMMAND_ID)).toEqual(theirs);
      await expect(page.getByTestId("provider-detail-title")).toHaveText("My agent");
      await leaveProviderDetail(page);
    });

    await test.step("a copy leaves alone one another device added a moment earlier", async () => {
      const theirs = { extends: "claude", label: "Their work" };
      await fillCopy("Work");
      stopListening(true);
      await otherDevice.patchDaemonConfig({ providers: { "claude-work": theirs } });
      await create.click();
      stopListening(false);
      await expect
        .poll(() => readConfiguredProvider("claude-work-2"))
        .toEqual({ extends: "claude", label: "Work" });
      expect(await readConfiguredProvider("claude-work")).toEqual(theirs);
      await expect(page.getByTestId("provider-detail-title")).toHaveText("Work");
      await leaveProviderDetail(page);
    });

    await test.step("and the registry opens theirs instead of writing over it", async () => {
      const theirs = { extends: "acp", label: "Their Junie", command: ["their-junie"] };
      await findJunie();
      stopListening(true);
      await otherDevice.patchDaemonConfig({ providers: { junie: theirs } });
      await addJunie.click();
      // Only the list comes back. A config push arriving late would fill the cache Add must fill.
      gate.setServerMessageSuppressed("providers_snapshot_update", false);
      await expect(page.getByTestId("provider-detail-title")).toHaveText("Their Junie", {
        timeout: 30_000,
      });
      expect(await readConfiguredProvider("junie")).toEqual(theirs);
      // The page shows theirs, though this app never heard the change.
      await expectProviderActions(page, { offers: ["Remove"], withholds: [] });
      const advanced = page.getByTestId("provider-advanced");
      await expect(advanced.getByText("their-junie", { exact: true })).toBeVisible();
    });
  } finally {
    await otherDevice
      .patchDaemonConfig({
        removeProviders: [
          "claude-2",
          "claude-3",
          "claude-work",
          "claude-work-2",
          "junie",
          CUSTOM_COMMAND_ID,
          `${CUSTOM_COMMAND_ID}-2`,
        ],
      })
      .catch(() => undefined);
    await otherDevice.close().catch(() => undefined);
  }
});

// The app's first client to a host decodes the provider list itself; the clients it builds later
// do not, so a list read straight off the client comes back empty there.
test("Create knows the host's providers after the app moved to another connection", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await gotoAppShell(page);
  const host = await giveHostTwoConnections(page, {
    serverId: getServerId(),
    port: getE2EDaemonPort(),
  });
  try {
    await openSettings(page);
    await openSettingsHost(page, getServerId());
    await openSettingsHostSection(page, getServerId(), "providers");
    await expect(page.getByTestId("provider-row-claude")).toBeVisible();

    host.loseConnection();
    await expect(page.getByTestId("provider-list-add")).toHaveCount(0);
    host.offerOtherConnection();
    await expect(page.getByTestId("provider-row-claude")).toBeVisible({ timeout: 90_000 });

    // Only the host's list names `mock-slow`: it is neither built in nor in config, so an ID
    // chosen without the list would be exactly that one.
    await openDuplicateProvider(page, "header");
    await chooseProviderToCopy(page, "Mock Load Test");
    await submitDuplicate(page, { name: "Slow" });
    await expect
      .poll(() => readConfiguredProvider("mock-slow-2"))
      .toMatchObject({ extends: "mock", label: "Slow" });
    expect(await readConfiguredProvider("mock-slow")).toBeUndefined();
  } finally {
    host.close();
    const client = await connectDaemonClient<ProviderRemovalDaemonClient>({
      clientIdPrefix: "provider-collision-e2e",
    });
    await client.patchDaemonConfig({ removeProviders: ["mock-slow", "mock-slow-2"] });
    await client.close();
  }
});

test("Add provider asks what to add, from the page header and from under the list", async ({
  page,
}) => {
  const gate = await installDaemonWebSocketGate(page);
  const client = await connectDaemonClient<ProviderRemovalDaemonClient>({
    clientIdPrefix: "provider-kinds-e2e",
  });
  const registrySearch = page.getByRole("textbox", { name: "Search providers" });
  const duplicateForm = page.getByTestId("duplicate-provider-form");
  const commandForm = page.getByTestId("custom-command-form");
  const duplicateKind = page.getByRole("button", {
    name: "Duplicate one of your providers",
    exact: true,
  });
  try {
    await gotoAppShell(page);
    await openSettings(page);
    await openSettingsHost(page, getServerId());
    await openSettingsHostSection(page, getServerId(), "providers");

    await test.step("the page offers one way to add, under one heading", async () => {
      await expect(page.getByTestId("provider-row-claude")).toBeVisible();
      await expect(page.getByRole("button", { name: "Duplicate a provider" })).toHaveCount(0);
      const detail = page.getByTestId("settings-detail-pane");
      await expect(detail.getByText("Providers", { exact: true })).toHaveCount(1);
    });

    await test.step("the header button asks for the kind before anything else", async () => {
      await openAddProvider(page, "header");
      await expect(duplicateKind).toBeVisible();
      await expect(
        page.getByText(
          "The same CLI with its own name and settings, for example a second account.",
        ),
      ).toBeVisible();
      await expect(registrySearch).toHaveCount(0);
      await expect(duplicateForm).toHaveCount(0);
    });

    await test.step("each kind opens its own step, which leads back", async () => {
      await chooseProviderKind(page, "From the registry");
      await expect(registrySearch).toBeVisible();
      await backToProviderKinds(page);
      await expect(registrySearch).toHaveCount(0);
      await chooseProviderKind(page, "Duplicate one of your providers");
      await expect(duplicateForm).toBeVisible();
      await backToProviderKinds(page);
      await expect(duplicateForm).toHaveCount(0);
      await chooseProviderKind(page, "Custom command");
      await expect(commandForm).toBeVisible();
      await backToProviderKinds(page);
      await expect(commandForm).toHaveCount(0);
      await closeAddProvider(page);
    });

    await test.step("the row under the list asks the same, from the start each time", async () => {
      await openAddProvider(page, "list");
      await chooseProviderKind(page, "From the registry");
      await closeAddProvider(page);
      await openAddProvider(page, "list");
      await expect(registrySearch).toHaveCount(0);
      await closeAddProvider(page);
    });

    await test.step("an add still running is still running from the other button", async () => {
      const write = gate.routeClientRequests(
        (request) => (request.type === "set_daemon_config_request" ? "hold" : null),
        "Provider not added",
      );
      const add = page.getByRole("button", { name: "Add Junie", exact: true });
      await openProviderRegistry(page, "header");
      await findAcpCatalogProvider(page, "Junie");
      await add.click();
      await write.waitForHeldRequest();
      await closeAddProvider(page);
      await openProviderRegistry(page, "list");
      await findAcpCatalogProvider(page, "Junie");
      await expect(add).toBeDisabled();
      await closeAddProvider(page);
      write.remove();
      write.release();
      await expect(page.getByTestId("provider-row-junie")).toBeVisible({ timeout: 60_000 });
      // The sheet it was started from is gone, so it opens nothing.
      await expect(page.getByTestId("provider-detail-title")).toHaveCount(0);
    });

    await test.step("one left behind by Back holds up the next step and opens nothing", async () => {
      await client.patchDaemonConfig({ removeProviders: ["junie"] });
      const write = gate.routeClientRequests(
        (request) => (request.type === "set_daemon_config_request" ? "hold" : null),
        "Provider not added",
      );
      await openProviderRegistry(page, "header");
      await findAcpCatalogProvider(page, "Junie");
      await page.getByRole("button", { name: "Add Junie", exact: true }).click();
      await write.waitForHeldRequest();
      await backToProviderKinds(page);
      await chooseProviderKind(page, "Duplicate one of your providers");
      await duplicateForm.getByRole("textbox", { name: "Name", exact: true }).fill("Third");
      await expect(page.getByTestId("instance-create")).toBeDisabled();
      write.remove();
      write.release();
      await expect(page.getByTestId("provider-row-junie")).toBeVisible({ timeout: 60_000 });
      await expect(page.getByTestId("instance-create")).toBeEnabled();
      await expect(duplicateForm).toBeVisible();
      await expect(page.getByTestId("provider-detail-title")).toHaveCount(0);
      await closeAddProvider(page);
    });

    await test.step("a custom command left behind by Back opens nothing", async () => {
      const write = gate.routeClientRequests(
        (request) => (request.type === "set_daemon_config_request" ? "hold" : null),
        "Provider not added",
      );
      await openCustomCommand(page, "header");
      await fillCustomCommand(page, { name: "My agent", command: "my-agent --acp" });
      await createCustomCommandButton(page).click();
      await write.waitForHeldRequest();
      await backToProviderKinds(page);
      await chooseProviderKind(page, "Duplicate one of your providers");
      await duplicateForm.getByRole("textbox", { name: "Name", exact: true }).fill("Third");
      await expect(page.getByTestId("instance-create")).toBeDisabled();
      write.remove();
      write.release();
      // Create comes back once the custom command has landed, which is when it would have opened.
      await expect(page.getByTestId("instance-create")).toBeEnabled({ timeout: 30_000 });
      await expect(duplicateForm).toBeVisible();
      await expect(page.getByTestId("provider-detail-title")).toHaveCount(0);
      await closeAddProvider(page);
    });

    await test.step("duplicates a provider from the row under the list", async () => {
      await openDuplicateProvider(page, "list");
      await createDuplicate(page, { name: "Second" });
      expect(await readConfiguredProvider("claude-second")).toEqual({
        extends: "claude",
        label: "Second",
      });
    });
  } finally {
    await client
      .patchDaemonConfig({ removeProviders: ["claude-second", "junie", CUSTOM_COMMAND_ID] })
      .catch(() => undefined);
    await client.close().catch(() => undefined);
  }
});

test("offers no provider instances on a host without the feature", async ({ page }) => {
  await stripServerFeature(page, { port: getE2EDaemonPort(), feature: "providerInstances" });
  await gotoAppShell(page);
  await openSettings(page);
  await openSettingsHost(page, getServerId());
  await openSettingsHostSection(page, getServerId(), "providers");

  await expect(page.getByTestId("provider-row-claude")).toBeVisible();
  await openAddProvider(page, "header");
  await expect(
    page.getByRole("button", { name: "Duplicate one of your providers", exact: true }),
  ).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Custom command", exact: true })).toBeVisible();
  await closeAddProvider(page);

  await openProviderDetail(page, "Claude");
  await expectProviderActions(page, { offers: ["Docs"], withholds: ["Duplicate"] });
  // The host still publishes Claude's settings in its snapshot.
  await expect(page.getByTestId("provider-settings-form")).toHaveCount(0);
  await expect(page.getByTestId("provider-advanced")).toHaveCount(0);
});

// An ACP provider whose command prints a long error and exits before it answers.
const NOISY_PROVIDER = { id: "noisy-acp", name: "Noisy ACP" } as const;
const NOISY_SCRIPT =
  'for (let i = 1; i <= 60; i++) console.error("frame " + i); console.error("the last line"); process.exit(1);';

/** A test whose host has a provider that always fails with a long error. */
const noisyProviderTest = testWithProvider(NOISY_PROVIDER, {
  extends: "acp",
  command: [process.execPath, "-e", NOISY_SCRIPT],
});

noisyProviderTest("reads a long provider error to its end on a short phone", async ({ page }) => {
  await gotoAppShell(page);
  await openSettings(page);
  await openSettingsHost(page, getServerId());
  await openSettingsHostSection(page, getServerId(), "providers");
  await openProviderDetail(page, NOISY_PROVIDER.name);
  await page.setViewportSize({ width: 375, height: 568 });
  await expectProviderStatus(page, `${NOISY_PROVIDER.name} isn't available`);

  await openProviderError(page);
  await page.getByTestId("provider-error").getByText("frame 1", { exact: true }).hover();
  await page.mouse.wheel(0, 10_000);

  await expect(page.getByText("the last line", { exact: true })).toBeInViewport({ ratio: 1 });
});

// The status line lets a press beside its text through to the pencil above it. The text takes its own.
for (const input of [
  { name: "with a pointer at 1280", viewport: { width: 1280, height: 800 }, touch: false },
  { name: "by touch at 390", viewport: MOBILE_VIEWPORT, touch: true },
]) {
  noisyProviderTest.describe(`a failing provider's status text, pressed ${input.name}`, () => {
    noisyProviderTest.use({
      viewport: input.viewport,
      hasTouch: input.touch,
      isMobile: input.touch,
    });

    noisyProviderTest("opens the error sheet", async ({ page }) => {
      await gotoAppShell(page);
      await gotoProviderPage(page, getServerId(), NOISY_PROVIDER.id);
      await expectProviderStatus(page, `${NOISY_PROVIDER.name} isn't available`);

      const status = page.getByTestId("provider-status").getByText("isn't available");
      await (input.touch ? status.tap() : status.click());

      await expect(page.getByTestId("provider-error")).toContainText("the last line");
    });
  });
}

// An ACP provider that runs until a test tells its command to fail, with two custom models.
const CHECKED_PROVIDER = { id: "checked-acp", name: "Checked ACP" } as const;
test.describe("a provider's model sections", () => {
  let client: ProviderRemovalDaemonClient;
  let failFlag: string;

  test.beforeEach(async ({ page: _page }, testInfo) => {
    failFlag = testInfo.outputPath("fail-checked-provider");
    client = await connectDaemonClient<ProviderRemovalDaemonClient>({
      clientIdPrefix: "provider-model-sections-e2e",
    });
    await client.patchDaemonConfig({
      providers: {
        [CHECKED_PROVIDER.id]: {
          extends: "acp",
          label: CHECKED_PROVIDER.name,
          command: [
            process.execPath,
            path.resolve(__dirname, "../support/fixtures/catalog-acp.cjs"),
            "1",
            failFlag,
          ],
          additionalModels: [
            { id: "team-alpha", label: "Team Alpha" },
            { id: "team-beta", label: "Team Beta" },
          ],
        },
      },
    });
  });

  test.afterEach(async () => {
    await rm(failFlag, { force: true });
    await client
      .patchDaemonConfig({ removeProviders: [CHECKED_PROVIDER.id] })
      .catch(() => undefined);
    await client.close().catch(() => undefined);
  });

  test("keeps Custom models in place through a failed check and its recovery", async ({ page }) => {
    const gate = await installDaemonWebSocketGate(page);
    await openCheckedProvider(page);
    const heading = page
      .getByTestId("provider-custom-models")
      .getByText("Custom models", { exact: true });
    const ready = await offsetInProviderDetail(page, heading);

    /** Checks again, holding the host's answer back long enough to look at the page. */
    async function checkAgain(outcome: string) {
      gate.holdNextServerMessage(REFRESH_RESPONSE);
      await chooseProviderAction(page, "Check again");
      await gate.waitForHeldServerMessage(REFRESH_RESPONSE);
      await expectProviderStatus(page, "Checking...");
      expect(await offsetInProviderDetail(page, heading)).toBe(ready);
      gate.releaseHeldServerMessage(REFRESH_RESPONSE);
      await expectProviderStatus(page, outcome);
      expect(await offsetInProviderDetail(page, heading)).toBe(ready);
    }

    await writeFile(failFlag, "");
    await checkAgain(`${CHECKED_PROVIDER.name} isn't available`);
    await expect(page.getByTestId("provider-model-list")).toHaveCount(0);

    await rm(failFlag);
    await checkAgain("Available");
    await expect(page.getByTestId("provider-model-list")).toBeVisible();
  });

  // Short enough that the page scrolls, so it can be left at its end with the search box on screen.
  for (const { layout, viewport } of [
    { layout: "wide", viewport: { width: 1280, height: 500 } },
    { layout: "compact", viewport: { width: 390, height: 600 } },
  ]) {
    test(`searching the models at the end of a ${layout} page leaves the search box in place`, async ({
      page,
    }) => {
      await openCheckedProvider(page);
      await page.setViewportSize(viewport);
      const search = page.getByRole("textbox", { name: "Search models" });
      const models = page.getByTestId("provider-discovered-models");
      const customRows = page
        .getByTestId("provider-custom-models")
        .getByRole("button", { name: /^Remove team-/ });
      await expect(models).toContainText("Team Beta");
      await scrollProviderDetailToEnd(page);
      const resting = await onScreenTop(search);
      const allModels = await models.innerText();

      async function expectAllModelsInPlace() {
        await expect(models).toHaveText(allModels, { useInnerText: true });
        expect(await onScreenTop(search)).toBe(resting);
      }

      await test.step("each keystroke of a query", async () => {
        for (const key of ["b", "e", "t", "a"]) {
          await search.press(key);
          expect(await onScreenTop(search)).toBe(resting);
        }
        await expect(models).toContainText("Team Beta");
        await expect(models).not.toContainText("Team Alpha");
        await expect(customRows).toHaveCount(2);
      });

      await test.step("each Backspace until the query is empty", async () => {
        for (let remaining = 3; remaining >= 0; remaining -= 1) {
          await search.press("Backspace");
          expect(await onScreenTop(search)).toBe(resting);
        }
        await expectAllModelsInPlace();
      });

      await test.step("a query with no match, then the clear button", async () => {
        await search.fill("nothing");
        await expect(models).toContainText("No models match your search");
        expect(await onScreenTop(search)).toBe(resting);
        await page.getByRole("button", { name: "Clear search" }).click();
        await expectAllModelsInPlace();
      });
    });
  }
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

// A duplicate, so it has a pencil, whose command exits before it answers.
const BROKEN_DUPLICATE = { id: "codex-broken", name: "Codex Work" } as const;

const brokenDuplicateTest = testWithProvider(BROKEN_DUPLICATE, {
  extends: "codex",
  command: [process.execPath, "-e", NOISY_SCRIPT],
});

brokenDuplicateTest.describe(
  "the pencil beside a failing duplicate's name, by touch at 390",
  () => {
    brokenDuplicateTest.use({ viewport: MOBILE_VIEWPORT, hasTouch: true, isMobile: true });

    brokenDuplicateTest("leaves a press on the error under it to the error", async ({ page }) => {
      await gotoAppShell(page);
      await gotoProviderPage(page, getServerId(), BROKEN_DUPLICATE.id);
      await expectProviderStatus(page, `${BROKEN_DUPLICATE.name} isn't available`);

      await pressTextBelowPencil(
        renamePencil(page, BROKEN_DUPLICATE.name),
        page.getByTestId("provider-status"),
      );

      await expect(page.getByTestId("provider-error-sheet")).toBeVisible();
    });
  },
);

const LONG_DUPLICATE = {
  id: "claude-long-name",
  name: "Claude Work for the platform and infrastructure team, EU region, on-call rotation B",
} as const;

/** A test whose host has a duplicate with a name far wider than any header. */
const longNameTest = testWithProvider(LONG_DUPLICATE, { extends: "claude" });

/** The built-in provider's page, whose short name leaves every glyph in its header room. */
async function gotoShortNamedProviderPage(page: Page): Promise<void> {
  await gotoProviderPage(page, getServerId(), "claude");
  await expectProviderPageLoaded(page, "Claude");
}

longNameTest("keeps the icons' size beside a long name", async ({ page }) => {
  // The breadcrumb shows where the provider page replaces its list.
  await page.setViewportSize(PAGES_WINDOW);
  await gotoAppShell(page);
  await gotoShortNamedProviderPage(page);
  const icon = await readProviderIconSize(page);
  const chevron = await readBreadcrumbChevronSize(page);

  await gotoProviderPage(page, getServerId(), LONG_DUPLICATE.id);
  await expect(renamePencil(page, LONG_DUPLICATE.name)).toBeVisible();

  expect(await readProviderIconSize(page)).toEqual(icon);
  expect(await readBreadcrumbChevronSize(page)).toEqual(chevron);
});

longNameTest.describe("a long name, by touch at 390", () => {
  longNameTest.use({ viewport: MOBILE_VIEWPORT, hasTouch: true, isMobile: true });

  longNameTest("keeps the icon's size and the pencil's whole target", async ({ page }) => {
    await gotoAppShell(page);
    await gotoShortNamedProviderPage(page);
    const icon = await readProviderIconSize(page);

    await gotoProviderPage(page, getServerId(), LONG_DUPLICATE.id);
    await expect(renamePencil(page, LONG_DUPLICATE.name)).toBeVisible();

    expect(await readProviderIconSize(page)).toEqual(icon);
    await expectPencilTouchTarget(
      renamePencil(page, LONG_DUPLICATE.name),
      page.getByTestId("provider-detail-title"),
    );
  });
});

// A duplicate, renamed from the sheet the model picker opens over itself.
const PICKED_DUPLICATE = { id: "claude-picked", name: "Claude Work" } as const;

test.describe("renaming a duplicate from the model picker", () => {
  let client: ProviderRemovalDaemonClient;

  test.beforeEach(async () => {
    client = await connectDaemonClient<ProviderRemovalDaemonClient>({
      clientIdPrefix: "provider-picker-rename-e2e",
    });
    await client.patchDaemonConfig({
      providers: { [PICKED_DUPLICATE.id]: { extends: "claude", label: PICKED_DUPLICATE.name } },
    });
  });

  test.afterEach(async () => {
    await client
      .patchDaemonConfig({ removeProviders: [PICKED_DUPLICATE.id] })
      .catch(() => undefined);
    await client.close().catch(() => undefined);
  });

  test("opens a provider sheet whose header stays put while the host's config arrives", async ({
    page,
    withWorkspace,
  }) => {
    // Tall enough that the sheet without its settings is shorter than the card's height cap.
    await page.setViewportSize({ width: 1280, height: 1600 });
    const gate = await installDaemonWebSocketGate(page);
    gate.holdNextClientRequest("get_daemon_config_request");
    const workspace = await withWorkspace({ prefix: "provider-sheet-header-" });
    await gotoWorkspace(page, workspace.workspaceId);
    await clickNewChat(page);
    await expectComposerVisible(page);
    await openModelPicker(page);
    const selector = page.getByTestId("combobox-desktop-container");
    await selector.getByTestId("model-provider-claude").click();
    await selector.getByTestId("selector-header-settings-claude").click();
    const sheet = page.getByTestId("provider-settings-sheet");
    const title = sheet.getByText("Claude", { exact: true }).first();
    const settings = sheet.getByTestId("provider-settings-form");
    await expect(sheet.getByTestId("provider-detail")).toBeVisible();
    await expect(settings).toHaveCount(0);
    const opened = await title.boundingBox();

    gate.releaseHeldClientRequest();
    await expect(settings).toBeVisible();

    expect((await title.boundingBox())?.y).toBe(opened?.y);
  });

  test("renames it over the desktop picker and leaves the picker open", async ({
    page,
    withWorkspace,
  }) => {
    const workspace = await withWorkspace({ prefix: "provider-picker-rename-" });
    await gotoWorkspace(page, workspace.workspaceId);
    await clickNewChat(page);
    await expectComposerVisible(page);
    await openModelPicker(page);
    const selector = page.getByTestId("combobox-desktop-container");
    const sheet = page.getByTestId("provider-settings-sheet");

    await test.step("a built-in provider's sheet offers no rename", async () => {
      await selector.getByTestId("model-provider-claude").click();
      await selector.getByTestId("selector-header-settings-claude").click();
      await expectProviderActions(page, { offers: ["Duplicate"], withholds: ["Rename"] });
      await expect(renamePencil(page, "Claude")).toHaveCount(0);
      await closeSheetByHeaderButton(page, "provider-settings-sheet");
    });

    await selector.getByTestId(`model-provider-${PICKED_DUPLICATE.id}`).click();
    await selector.getByTestId(`selector-header-settings-${PICKED_DUPLICATE.id}`).click();

    await test.step("Escape closes only the rename sheet", async () => {
      await openRenameByMenu(page);
      await fillRenameFields(page, { name: "Dropped", description: "Dropped too" });
      await page.keyboard.press("Escape");
      await expect(page.getByRole("textbox", { name: "Name", exact: true })).toHaveCount(0);
      await expect(sheet).toBeVisible();
      await expect(renamePencil(page, PICKED_DUPLICATE.name)).toBeVisible();
    });

    await test.step("Save renames the sheet behind it", async () => {
      await openRenameByPencil(page, PICKED_DUPLICATE.name);
      await fillRenameFields(page, { name: "Claude Client", description: "Client repositories" });
      await saveRename(page);
      await expect(renamePencil(page, "Claude Client")).toBeVisible();
      expect(await readConfiguredProvider(PICKED_DUPLICATE.id)).toMatchObject({
        label: "Claude Client",
        description: "Client repositories",
      });
      await closeSheetByHeaderButton(page, "provider-settings-sheet");
      await expect(selector).toBeVisible();
    });
  });

  test("renames it from the compact model page's provider sheet", async ({
    page,
    withWorkspace,
  }) => {
    const workspace = await withWorkspace({ prefix: "provider-picker-rename-compact-" });
    await gotoWorkspace(page, workspace.workspaceId);
    await clickNewChat(page);
    await expectComposerVisible(page);
    await page.setViewportSize(MOBILE_VIEWPORT);
    const modelPage = await openCompactModelPage(page);
    await modelPage.getByTestId(`model-provider-${PICKED_DUPLICATE.id}`).click();
    await page
      .getByRole("button", { name: `Open ${PICKED_DUPLICATE.name} settings`, exact: true })
      .click();

    await expectPencilTouchTarget(
      renamePencil(page, PICKED_DUPLICATE.name),
      page.getByTestId("provider-settings-sheet").getByText(PICKED_DUPLICATE.name, { exact: true }),
    );
    await openRenameByPencil(page, PICKED_DUPLICATE.name);
    await expectTypingReplacesName(page);
    await fillRenameFields(page, { name: "Claude Client", description: "Client repositories" });
    await saveRename(page);

    await expect(renamePencil(page, "Claude Client")).toBeVisible();
    await openRenameByMenu(page);
    await expectRenameFields(page, { name: "Claude Client", description: "Client repositories" });
    await cancelRename(page);
    await closeSheetByHeaderButton(page, "provider-settings-sheet");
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
