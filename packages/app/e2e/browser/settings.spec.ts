import { WSOutboundMessageSchema } from "@getpaseo/protocol/messages";
import { mkdir, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { expect, test, type Page } from "../support/fixtures";
import {
  buildHostAgentDetailRoute,
  buildHostWorkspaceRoute,
  buildNewWorkspaceRoute,
  buildSettingsHostSectionRoute,
  buildSettingsRoute,
  buildSettingsSectionRoute,
} from "@/utils/host-routes";
import { gotoAppShell, openSettings } from "../support/helpers/app";
import { createMockIdleAgent, openWorkspaceWithAgents } from "../support/helpers/archive-tab";
import {
  openCommandCenterWithShortcut,
  runCommandCenterItem,
  selectCommandCenterTab,
} from "../support/helpers/command-center";
import { expectComposerText } from "../support/helpers/composer";
import { connectDaemonClient } from "../support/helpers/daemon-client-loader";
import { getE2EDaemonPort, wsRoutePatternForPort } from "../support/helpers/daemon-port";
import { TEST_HOST_LABEL } from "../support/helpers/daemon-registry";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import { expectDevicesNeverLoadedOffline } from "../support/helpers/access-control";
import {
  addOfflineHostAndReload,
  expectCompactHostsSettingsOpen,
  keepStorageOnNextLoad,
  manageHostsButton,
} from "../support/helpers/hosts";
import { startIsolatedHostDaemon } from "../support/helpers/isolated-host-daemon";
import {
  clickNewChat,
  expectAgentTabActive,
  gotoWorkspace,
  waitForTabBar,
} from "../support/helpers/launcher";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import {
  expectNewWorkspaceDraft,
  fillNewWorkspaceDraft,
  openGlobalNewWorkspaceComposer,
} from "../support/helpers/new-workspace";
import { openPhoneHostsPicker } from "../support/helpers/phone-sidebar";
import { expectAppRoute } from "../support/helpers/route-assertions";
import { seedWorkspace } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import {
  activateSidebarHostSettingsWithKeyboard,
  addDirectHostFromSettings,
  bindCommandCenterToEnter,
  captureCompactSidebarContext,
  changeSettingsInterfaceFontSizeKeepingSidebarPosition,
  changeSettingsSyntaxTheme,
  changeSettingsTypography,
  clickEditHostLabel,
  clickSettingsBackToWorkspace,
  closeCompactSettings,
  closeCompactSidebar,
  closeCompactSidebarToSettings,
  connectDirectHost,
  connectDirectHostExpectingPassword,
  dismissHostRefusalSheet,
  editRestartRecoveryPrompt,
  expectAboutContent,
  expectAddHostMethodOptions,
  expectAppearanceContent,
  expectCompactSettingsList,
  expectCompactSidebarOpen,
  expectDaemonPagesAvailable,
  expectDaemonPagesUnavailable,
  expectDiagnosticsContent,
  expectDirectConnectionMode,
  expectDirectFormFullyVisible,
  expectDirectFormModeDisabled,
  expectDirectHostFormValues,
  expectDirectHostSslDisabled,
  expectDirectHostSslEnabled,
  expectDirectHostUriHidden,
  expectDirectHostUriValue,
  expectGeneralContent,
  expectCompactHeaderNamesHost,
  expectCompactHostPages,
  expectHostActionCards,
  expectHostConnectionPage,
  expectNoSettingsHost,
  expectHostConnectionsCard,
  expectHostInjectMcpCard,
  expectHostLabelDisplayed,
  expectHostLabelEditMode,
  expectHostNoDaemonLifecycleRow,
  expectHostOnlineWithoutError,
  expectHostPasswordRefusalInline,
  expectHostProvidersCard,
  expectHostRefusalPasswordError,
  expectHostRefusalSheet,
  expectIdleAgentRelease,
  expectNoHostRefusalSheet,
  expectProviderNotOnHost,
  expectProviderPageLoaded,
  expectRestartRecoveryEnabled,
  expectRestartRecoveryPrompt,
  expectRetiredSidebarSectionsAbsent,
  expectSettingsBackButton,
  expectSettingsDetailScrollOffset,
  expectSettingsHeader,
  expectSettingsHostClosed,
  expectSettingsHostOpen,
  expectSettingsSidebarHidden,
  expectSettingsSidebarScrollOffset,
  expectSettingsSidebarSections,
  expectSettingsSidebarVisible,
  fillDirectHostAddress,
  fillDirectHostPromptPassword,
  fillDirectHostUri,
  goBackInSettings,
  gotoProviderPage,
  normalizeSettingsFontSizes,
  openAddHostFlow,
  openHostConnectionPage,
  openCompactSettings,
  openCompactSettingsHost,
  openCompactSidebarOverSettings,
  openCompactWorkspaceFromSidebar,
  openHostSection,
  openSettingsFromCompactSidebar,
  openSettingsHost,
  pressSettingsHost,
  openSettingsHostSection,
  openSettingsSection,
  openSidebarHostPicker,
  pasteClipboardIntoDirectField,
  pasteIntoDirectHost,
  pasteIntoMiddleOfDirectHost,
  removeCurrentHostFromSettings,
  reopenHostPasswordRefusalSheet,
  revealSettingsSidebarSection,
  revealSettingsSyntaxTheme,
  scrollSettingsDetailDown,
  scrollSettingsSidebarToEnd,
  scrollSettingsSidebarUp,
  seedSavedSettingsHosts,
  selectDirectConnectionMode,
  selectHostConnectionType,
  selectSettingsHost,
  selectSettingsHostSectionsRapidly,
  setIdleAgentRelease,
  setRestartRecoveryEnabled,
  sidebarHostRowButton,
  submitHostRefusalPassword,
  swipeTouchHorizontal,
  tapSidebarSettingsToRevealSettings,
  toggleDirectHostSsl,
  typeDirectHostCharacters,
  verifyLegacyHostSettingsRedirect,
} from "../support/helpers/settings";
import {
  cancelRebinding,
  clearShortcut,
  expectShortcutRows,
  openShortcutSettings,
  pressCapturedKeys,
  saveRebinding,
  resetAllShortcuts,
  searchShortcuts,
  shortcutRow,
  shortcutSearch,
  startRebinding,
} from "../support/helpers/shortcut-settings";
import { selectSidebarStatusGrouping } from "../support/helpers/sidebar";
import { openCompactSidebar } from "../support/helpers/usage-sidebar-item";

async function openWorkspace(page: Page, workspace: { workspaceId: string }) {
  await page.goto(buildHostWorkspaceRoute(getServerId(), workspace.workspaceId));
  await expect(page.getByTestId("menu-button")).toBeVisible();
}

async function pressSettingsToggleShortcut(page: Page) {
  const modifier = process.platform === "darwin" ? "Meta" : "Control";
  await page.keyboard.press(`${modifier}+Comma`);
}

async function openComposerTab(page: Page, agentId: string) {
  await page
    .getByTestId(`workspace-tab-agent_${agentId}`)
    .filter({ visible: true })
    .first()
    .click();
  await expectAgentTabActive(page, agentId);
  await expect(page.getByRole("textbox", { name: "Message agent..." })).toBeVisible();
}

async function openAgentRouteAndExpectFocused(input: {
  page: Page;
  serverId: string;
  workspaceId: string;
  agentId: string;
}) {
  await input.page.goto(
    buildHostAgentDetailRoute(input.serverId, input.agentId, input.workspaceId),
  );
  await input.page.waitForURL(
    (url) => url.pathname.includes("/workspace/") && !url.searchParams.has("open"),
    { timeout: 60_000 },
  );
  await waitForTabBar(input.page);
  await expectAgentTabActive(input.page, input.agentId);
}

async function selectSendingOption(page: Page, setting: string, option: string) {
  await page.getByRole("button", { name: new RegExp(`^${setting}:`) }).click();
  await page.getByRole("menuitem", { name: option, exact: true }).click();
  await expect(
    page.getByRole("button", { name: `${setting}: ${option}`, exact: true }),
  ).toBeVisible();
}

async function sendDraftWithShortcut(page: Page, draft: string, shortcut: string) {
  const composer = page.getByRole("textbox", { name: "Message agent..." });
  await composer.fill(draft);
  await composer.press(shortcut);
  await expectComposerText(composer, "");
  await expect(page.getByText(draft, { exact: true })).toBeVisible();
}

async function openSidebarAddHost(page: Page) {
  await page.getByRole("button", { name: "Hosts", exact: true }).click();
  await page.getByRole("option", { name: "Add host", exact: true }).click();
  await expect(page.getByRole("button", { name: "Direct connection", exact: true })).toBeVisible();
}

// ---------------------------------------------------------------------------
// Desktop navigation, sections, Escape hierarchy, and responsive layout
// ---------------------------------------------------------------------------

test.describe("Settings sidebar scroll and typography", () => {
  test.use({ viewport: { width: 1000, height: 500 } });

  test("clamps after resizing, keeps sidebar/detail scroll independent, and updates typography", async ({
    page,
  }) => {
    await gotoAppShell(page);
    await openSettings(page);

    await test.step("clamps after resizing and starts a fresh visit at the top", async () => {
      await scrollSettingsSidebarToEnd(page);
      await page.setViewportSize({ width: 1000, height: 1100 });
      await expectSettingsSidebarScrollOffset(page, 0);
      await page.setViewportSize({ width: 1000, height: 500 });
      await openSettingsSection(page, "appearance");
      await expectSettingsSidebarScrollOffset(page, 0);
      await scrollSettingsSidebarToEnd(page);
      await clickSettingsBackToWorkspace(page);
      await openSettings(page);
      await expectSettingsSidebarScrollOffset(page, 0);
    });

    await test.step("updates syntax theme, typography, and normalizes font sizes in Appearance", async () => {
      await openSettingsSection(page, "appearance");
      const offset = await revealSettingsSyntaxTheme(page);
      await changeSettingsSyntaxTheme(page, "Dracula");
      await expectSettingsDetailScrollOffset(page, offset);

      await changeSettingsTypography(page);
      await normalizeSettingsFontSizes(page);
    });

    await test.step("keeps the sidebar context through interface font changes", async () => {
      await openSettingsSection(page, "appearance");
      await scrollSettingsSidebarToEnd(page);
      const offset = await changeSettingsInterfaceFontSizeKeepingSidebarPosition(page, 20);
      await openSettingsHostSection(page, getServerId(), "providers");
      await expectSettingsSidebarScrollOffset(page, offset);
    });

    await test.step("keeps sidebar and detail scrolling independent across selections", async () => {
      // Tall enough for the end of the rail to hold every page this step opens.
      await page.setViewportSize({ width: 1000, height: 700 });
      const sidebarOffset = await scrollSettingsSidebarToEnd(page);
      await openSettingsHostSection(page, getServerId(), "providers");
      await expect(page.getByTestId("host-page-providers-card")).toBeVisible();
      const detailOffset = await scrollSettingsDetailDown(page);
      await expectSettingsSidebarScrollOffset(page, sidebarOffset);

      await scrollSettingsSidebarUp(page, 60);
      await expectSettingsSidebarScrollOffset(page, sidebarOffset - 60);
      await expectSettingsDetailScrollOffset(page, detailOffset);

      const scrollTop = await scrollSettingsSidebarToEnd(page);
      await selectSettingsHostSectionsRapidly(page);
      await openSettingsHostSection(page, getServerId(), "providers");
      await expect(page.getByTestId("host-page-providers-card")).toBeVisible();
      await expectSettingsSidebarScrollOffset(page, scrollTop);

      await expect(page.getByTestId("settings-host-section-providers")).toBeInViewport();
      for (const section of [
        "providers",
        "terminals",
        "providers",
        "terminals",
        "providers",
      ] as const) {
        await openSettingsHostSection(page, getServerId(), section);
        await expectSettingsHeader(page, section === "providers" ? "Providers" : "Terminals");
        await expectSettingsSidebarScrollOffset(page, scrollTop);
      }

      // Short enough that the app's own pages scroll out of view.
      await page.setViewportSize({ width: 1000, height: 500 });
      const sidebar = page.getByTestId("settings-sidebar");
      const appScrollTop = await revealSettingsSidebarSection(page, "about");
      await expect(sidebar.getByRole("button", { name: "About", exact: true })).toBeInViewport();
      await openSettingsSection(page, "about");
      await expectAboutContent(page);
      await expectDiagnosticsContent(page);
      await expectSettingsSidebarScrollOffset(page, appScrollTop);

      // Scroll up before clicking Shortcuts so Playwright doesn't scroll the sidebar itself.
      await scrollSettingsSidebarUp(page, 60);
      await expectSettingsSidebarScrollOffset(page, appScrollTop - 60);
      await openSettingsSection(page, "shortcuts");
      await expectSettingsSidebarScrollOffset(page, appScrollTop - 60);
    });
  });
});

test.describe("Settings navigation and composer integration", () => {
  test("navigates sections, legacy redirects, responsive split, and Escape ownership", async ({
    page,
    withWorkspace,
  }) => {
    const workspace = await withWorkspace({ prefix: "settings-nav-journey-" });

    await test.step("the sidebar host row opens Daemon in one click", async () => {
      await openWorkspace(page, workspace);
      await openSidebarHostPicker(page);
      await sidebarHostRowButton(page).click();
      await expectAppRoute(page, buildSettingsHostSectionRoute(getServerId(), "daemon"));
    });

    await test.step("clicking sidebar sections updates URL and renders content", async () => {
      await openSettingsSection(page, "about");
      await expectSettingsHeader(page, "About");
      await expectAboutContent(page);
      await expectDiagnosticsContent(page);

      await openSettingsSection(page, "general");
      await expectSettingsHeader(page, "General");
      await expectGeneralContent(page);

      await openSettingsSection(page, "appearance");
      await expectSettingsHeader(page, "Appearance");
      await expectAppearanceContent(page);

      await clickSettingsBackToWorkspace(page);
      await expect(page).not.toHaveURL(/\/settings(\/|$)/);
    });

    await test.step("Escape closes settings dropdowns and modals before leaving settings", async () => {
      await openSettings(page);
      await openSettingsSection(page, "appearance");
      await page.getByLabel(/Highlight theme:/).click();
      await expect(page.getByRole("menuitem", { name: "GitHub", exact: true })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.getByRole("menuitem", { name: "GitHub", exact: true })).toHaveCount(0);
      await expect(page).toHaveURL(/\/settings(\/|$)/);

      await openAddHostFlow(page);
      await expect(page.getByText("Add connection", { exact: true })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.getByText("Add connection", { exact: true })).toHaveCount(0);
      await expect(page).toHaveURL(/\/settings(\/|$)/);

      await page.keyboard.press("Escape");
      await expect(page).not.toHaveURL(/\/settings(\/|$)/);
    });

    await test.step("responsive split keeps sidebar visible down to 600px and hides it below", async () => {
      await gotoWorkspace(page, workspace.workspaceId);
      await openSettings(page);
      await openSettingsSection(page, "appearance");
      for (const width of [951, 720, 600]) {
        await page.setViewportSize({ width, height: 951 });
        await expectSettingsSidebarVisible(page);
        await expect(page.getByTestId("settings-detail-pane")).toBeVisible();
        await expectAppearanceContent(page);
      }
      await page.setViewportSize({ width: 599, height: 951 });
      await expectSettingsSidebarHidden(page);
      await expectAppearanceContent(page);
      await page.setViewportSize({ width: 1280, height: 720 });
    });

    await test.step("/h/[serverId]/settings redirects to the host daemon section", async () => {
      await gotoAppShell(page);
      await verifyLegacyHostSettingsRedirect(page);
    });
  });

  test("Enter opens the active sidebar host row", async ({ page, withWorkspace }) => {
    await bindCommandCenterToEnter(page);
    const workspace = await withWorkspace({ prefix: "keyboard-host-settings-" });
    await openWorkspace(page, workspace);
    await openSidebarHostPicker(page);
    await activateSidebarHostSettingsWithKeyboard(page);

    await expectAppRoute(page, buildSettingsHostSectionRoute(getServerId(), "daemon"));
  });

  test("opening Settings closes the composer model selector in new and existing chats", async ({
    page,
    withWorkspace,
  }) => {
    await test.step("new chat model selector closes when opening Settings", async () => {
      const workspace = await withWorkspace({ prefix: "settings-model-selector-" });
      await gotoWorkspace(page, workspace.workspaceId);
      await clickNewChat(page);

      const selector = page.getByTestId("combined-model-selector").filter({ visible: true });
      const popover = page.getByTestId("combobox-desktop-container");
      await selector.click();
      await expect(popover).toBeVisible();

      await pressSettingsToggleShortcut(page);
      await expect(page).toHaveURL(/\/settings\/general$/);
      await expect(popover).toHaveCount(0);

      await clickSettingsBackToWorkspace(page);
      await expect(selector).toBeVisible();
      await expect(popover).toHaveCount(0);

      await selector.click();
      await expect(popover).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(popover).toHaveCount(0);
    });

    await test.step("existing chat model selector closes when opening Settings", async () => {
      const workspace = await seedMockAgentWorkspace({
        repoPrefix: "settings-existing-model-",
        title: "Settings model selector",
      });
      try {
        await openAgentRoute(page, {
          workspaceId: workspace.workspaceId,
          agentId: workspace.agentId,
        });

        const selector = page.getByTestId("combined-model-selector").filter({ visible: true });
        const popover = page.getByTestId("combobox-desktop-container");
        await selector.click();
        await expect(popover).toBeVisible();

        await pressSettingsToggleShortcut(page);
        await expect(page).toHaveURL(/\/settings\/general$/);
        await expect(popover).toHaveCount(0);

        await clickSettingsBackToWorkspace(page);
        await expect(selector).toBeVisible();
        await expect(popover).toHaveCount(0);

        await selector.click();
        await expect(popover).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(popover).toHaveCount(0);
      } finally {
        await workspace.cleanup();
      }
    });
  });

  test("the open host and the last page survive app sections and leaving Settings", async ({
    page,
  }) => {
    const primaryServerId = getServerId();
    const secondaryServerId = "srv_e2e_settings_secondary";
    const endpoint = `127.0.0.1:${getE2EDaemonPort()}`;
    await seedSavedSettingsHosts(page, [
      { serverId: primaryServerId, label: "First horse", endpoint },
      { serverId: secondaryServerId, label: "Stable horse", endpoint },
    ]);
    await gotoAppShell(page);
    await openSettings(page);
    await expectAppRoute(page, buildSettingsSectionRoute("general"));
    await expectSettingsHostClosed(page, primaryServerId);
    await expectSettingsHostClosed(page, secondaryServerId);

    await test.step("a host opens on Connection first, and stays open on app pages", async () => {
      await pressSettingsHost(page, primaryServerId);
      await expectHostConnectionPage(page, primaryServerId);
      await openSettingsHostSection(page, primaryServerId, "daemon");
      await openSettingsSection(page, "appearance");
      await expectSettingsHostOpen(page, primaryServerId);
    });

    await test.step("opening another host closes the first, which reopens on its last page", async () => {
      await pressSettingsHost(page, secondaryServerId);
      await expectHostConnectionPage(page, secondaryServerId);
      await expectSettingsHostOpen(page, secondaryServerId);
      await expectSettingsHostClosed(page, primaryServerId);
      await pressSettingsHost(page, primaryServerId);
      await expectAppRoute(page, buildSettingsHostSectionRoute(primaryServerId, "daemon"));
      await expectSettingsHostClosed(page, secondaryServerId);
    });

    await test.step("closing the open host keeps its page", async () => {
      await pressSettingsHost(page, primaryServerId);
      await expectSettingsHostClosed(page, primaryServerId);
      await expect(page.getByTestId("settings-host-section-daemon")).toHaveCount(0);
      await expectAppRoute(page, buildSettingsHostSectionRoute(primaryServerId, "daemon"));
      await expectSettingsHeader(page, "Daemon");
    });

    await test.step("reopening Settings returns to the page the user left, its host open", async () => {
      await clickSettingsBackToWorkspace(page);
      await openSettings(page);
      await expectAppRoute(page, buildSettingsHostSectionRoute(primaryServerId, "daemon"));
      await expectSettingsHostOpen(page, primaryServerId);

      await openSettingsSection(page, "appearance");
      await clickSettingsBackToWorkspace(page);
      await openSettings(page);
      await expectAppRoute(page, buildSettingsSectionRoute("appearance"));
    });

    await test.step("a removed host is not returned to", async () => {
      await openHostConnectionPage(page, secondaryServerId);
      await removeCurrentHostFromSettings(page);
      await expectNoSettingsHost(page, secondaryServerId);
      await clickSettingsBackToWorkspace(page);
      await openSettings(page);
      await expectAppRoute(page, buildSettingsSectionRoute("general"));
    });
  });
});

// ---------------------------------------------------------------------------
// Host page, Add host, host selection, and daemon config controls
// ---------------------------------------------------------------------------

async function holdInstructionPolicy(page: Page, port: string) {
  let offline = false;
  const disconnect = new Set<() => void>();
  let releasePolicy = false;
  let fetchedWorkspaces = false;
  const heldResponses: (() => void)[] = [];
  await page.routeWebSocket(wsRoutePatternForPort(port), (browser) => {
    if (offline) {
      void browser.close();
      return;
    }
    disconnect.add(() => void browser.close());
    const server = browser.connectToServer();
    server.onMessage((message) => {
      if (typeof message === "string" && message.includes('"fetch_workspaces_response"')) {
        fetchedWorkspaces = true;
      }
      if (typeof message === "string" && message.includes('"host.instructions.manage.response"')) {
        const frame = WSOutboundMessageSchema.parse(JSON.parse(message));
        if (
          frame.type === "session" &&
          frame.message.type === "host.instructions.manage.response"
        ) {
          frame.message.payload.requests = ["Build review", "Release review"].map(
            (agentTitle, index) => ({
              id: `00000000-0000-4000-8000-00000000000${index}`,
              sourceId: "test-instruction-sender",
              workspaceId: "receiving-workspace",
              agentId: `conversation-${index}`,
              agentTitle,
              prompt: "Run the local checks",
            }),
          );
          const sendResponse = () => browser.send(JSON.stringify(frame));
          if (releasePolicy) sendResponse();
          else heldResponses.push(sendResponse);
          return;
        }
      }
      browser.send(message);
    });
  });
  return {
    disconnect() {
      offline = true;
      for (const close of disconnect) close();
    },
    responsesHeld: () => heldResponses.length,
    workspacesFetched: () => fetchedWorkspaces,
    release() {
      releasePolicy = true;
      for (const send of heldResponses.splice(0)) send();
    },
  };
}

async function omitHostInstructionCapability(page: Page, port: string) {
  await page.routeWebSocket(wsRoutePatternForPort(port), (browser) => {
    const server = browser.connectToServer();
    server.onMessage((message) => {
      if (typeof message === "string" && message.includes('"server_info"')) {
        const frame = WSOutboundMessageSchema.parse(JSON.parse(message));
        if (
          frame.type === "session" &&
          frame.message.type === "status" &&
          frame.message.payload.status === "server_info" &&
          frame.message.payload.features
        ) {
          Reflect.deleteProperty(
            frame.message.payload.features,
            "hostInstructionWorkspacePolicies",
          );
          browser.send(JSON.stringify(frame));
          return;
        }
      }
      browser.send(message);
    });
  });
}

test.describe("Settings host page and connections", () => {
  test("instruction overrides wait for the saved policies", async ({ page }, testInfo) => {
    const serverId = getServerId();
    const port = getE2EDaemonPort();
    const hydration = await holdInstructionPolicy(page, port);
    await seedSavedSettingsHosts(page, [
      { serverId, label: TEST_HOST_LABEL, endpoint: `127.0.0.1:${port}` },
      { serverId: "test-instruction-sender", label: "Instruction sender", endpoint: "127.0.0.1:1" },
    ]);
    await page.reload();
    await openSettings(page);
    await openSettingsHost(page, serverId);
    await openHostSection(page, serverId, "devices");
    await expect.poll(hydration.responsesHeld).toBeGreaterThan(0);
    await expect.poll(hydration.workspacesFetched).toBe(true);
    await page.getByTestId("host-instruction-source").click();
    await page.getByText("Instruction sender", { exact: true }).last().click();
    await expect(page.getByTestId("host-instruction-policy")).toBeDisabled();
    await expect(page.getByTestId("host-instruction-workspace")).toBeDisabled();

    hydration.release();
    await expect(page.getByTestId("host-instruction-policy")).toBeEnabled();
    await expect(page.getByTestId("host-instruction-workspace")).toBeEnabled();
    const instructions = page.getByTestId("host-instructions-section");
    await expect(instructions.getByText(/Instruction sender is offline/)).toBeVisible();
    await expect(
      instructions.getByRole("button", { name: "Save instruction policy" }),
    ).toBeDisabled();
    await expect(instructions.getByText("Build review · conversation-0")).toBeVisible();
    await expect(instructions.getByText("Release review · conversation-1")).toBeVisible();
    await expect(instructions.getByText("Run the local checks", { exact: true })).toHaveCount(2);
    await instructions.screenshot({
      animations: "disabled",
      path: testInfo.outputPath("instruction-approvals.png"),
    });
    const deny = instructions.getByRole("button", { name: "Deny", exact: true }).first();
    await deny.click();
    await expect(
      instructions.getByText("Could not update incoming instructions. Try again."),
    ).toBeVisible();
    await expect(instructions.getByText("Instruction does not exist")).toHaveCount(0);
    await expect(deny).toBeEnabled();

    hydration.disconnect();
    await expect(deny).toBeDisabled();
    await expect(instructions.getByText("Release review · conversation-1")).toBeVisible();
  });

  test("shares and revokes workspace activity independently of instructions", async ({
    page,
  }, testInfo) => {
    const readerId = getServerId();
    const receiver = await startIsolatedHostDaemon("srv_e2e_activity_receiver", {
      mutableRelay: { enabled: true },
    });
    const client = await connectDaemonClient<DaemonClient>({
      clientIdPrefix: "activity-summary",
      port: receiver.port,
    });
    try {
      const directory = path.join(receiver.paseoHome, "Release checks");
      await mkdir(directory);
      const { workspace } = await client.createWorkspace({
        source: { kind: "directory", path: directory },
      });
      if (!workspace) throw new Error("Could not create summary workspace");
      await seedSavedSettingsHosts(page, [
        {
          serverId: readerId,
          label: "Build workstation",
          endpoint: `127.0.0.1:${getE2EDaemonPort()}`,
        },
        {
          serverId: receiver.serverId,
          label: "Review host",
          endpoint: `127.0.0.1:${receiver.port}`,
        },
      ]);
      await page.reload();
      await openSettings(page);
      await selectSettingsHost(page, receiver.serverId);
      await openSettingsHost(page, receiver.serverId);
      await openHostSection(page, receiver.serverId, "devices");
      await expect(page.getByText("Device access", { exact: true })).toBeVisible();
      await expect(page.getByText("Connectivity", { exact: true }).first()).toBeVisible();
      await expect(page.getByText("Agent-to-agent permissions", { exact: true })).toBeVisible();
      const panel = page.getByTestId("host-activity-summary-panel");
      await panel.scrollIntoViewIfNeeded();
      const share = panel.getByRole("button", { name: "Save sharing policy", exact: true });
      await panel.getByTestId("host-activity-summary-reader").click();
      await page.getByRole("option", { name: "Build workstation", exact: true }).click();
      await expect(share).toBeDisabled();
      await panel.getByTestId("host-summary-default").click();
      await page.getByRole("option", { name: "All workspaces", exact: true }).click();
      await panel.scrollIntoViewIfNeeded();
      await panel.getByTestId("host-activity-summary-workspace").click();
      await page.getByRole("option", { name: "Release checks", exact: true }).click();
      await panel.scrollIntoViewIfNeeded();
      await panel.getByTestId("host-summary-override").click();
      await page.getByRole("option", { name: "Exclude", exact: true }).click();
      await expect(share).toBeEnabled();
      await share.click();
      const revoke = panel.getByRole("button", { name: "Revoke", exact: true });
      await expect(revoke).toBeEnabled();
      expect(await client.manageHostInstructions({ action: "list" })).toMatchObject({
        hostPolicies: [],
        summaryGrants: [],
        summaryPolicies: [
          {
            sourceId: readerId,
            policy: {
              defaultAccess: "all",
              overrides: [{ workspaceId: workspace.id, access: "exclude" }],
            },
          },
        ],
      });
      await page.setViewportSize({ width: 1340, height: 2700 });
      await expect(panel.getByText("All workspaces · Release checks · Exclude")).toBeVisible();
      await page.screenshot({ animations: "disabled", path: testInfo.outputPath("devices.png") });
      const screenshot = await panel.screenshot({
        animations: "disabled",
        path: testInfo.outputPath("host-activity-summary.png"),
      });
      await testInfo.attach("Shared activity summary", {
        body: screenshot,
        contentType: "image/png",
      });
      await revoke.click();
      await expect(revoke).toHaveCount(0);
      expect((await client.manageHostInstructions({ action: "list" })).summaryPolicies).toEqual([]);
    } finally {
      await client.close();
      await receiver.close();
    }
  });

  test("shows when the sending daemon lacks host instruction support", async ({ page }) => {
    const serverId = getServerId();
    const sender = await startIsolatedHostDaemon("srv_e2e_instruction_sender");
    try {
      await omitHostInstructionCapability(page, String(sender.port));
      await seedSavedSettingsHosts(page, [
        { serverId, label: TEST_HOST_LABEL, endpoint: `127.0.0.1:${getE2EDaemonPort()}` },
        { serverId: sender.serverId, label: "Minibox", endpoint: `127.0.0.1:${sender.port}` },
      ]);
      await page.reload();
      await openSettings(page);
      await openSettingsHost(page, serverId);
      await openHostSection(page, serverId, "devices");

      const instructions = page.getByTestId("host-instructions-section");
      await instructions.getByTestId("host-instruction-source").click();
      await page.getByRole("option", { name: "Minibox", exact: true }).click();
      await expect(instructions.getByText(`Minibox → ${TEST_HOST_LABEL}`)).toBeVisible();
      await expect(
        instructions.getByText(/The daemon on Minibox does not support host instructions/),
      ).toBeVisible();
      await expect(
        instructions.getByRole("button", { name: "Save instruction policy" }),
      ).toBeDisabled();
    } finally {
      await sender.close();
    }
  });

  test.describe.configure({ timeout: 180_000 });

  test("visits host sections, direct provider routes, and persists restart recovery", async ({
    page,
  }) => {
    const serverId = getServerId();
    const port = getE2EDaemonPort();
    await gotoAppShell(page);
    await openSettings(page);

    await test.step("a lone host is open on arrival and its Connection page shows the seeded endpoint and label editor", async () => {
      await expectSettingsHostOpen(page, serverId);
      await openHostConnectionPage(page, serverId);
      await expectHostConnectionsCard(page, port);
      await expectHostLabelDisplayed(page);
      await clickEditHostLabel(page);
      await expectHostLabelEditMode(page, TEST_HOST_LABEL);
      await page.keyboard.press("Escape");
    });

    await test.step("tools, providers, daemon sections, and flat sidebar structure", async () => {
      await openHostSection(page, serverId, "tools");
      await expectSettingsHeader(page, "Tools & prompts");
      await expectHostInjectMcpCard(page);

      await expectHostProvidersCard(page, serverId);
      await expectSettingsHeader(page, "Providers");

      await openHostSection(page, serverId, "daemon");
      await expectSettingsHeader(page, "Daemon");
      await expectHostActionCards(page, serverId);

      await openHostSection(page, serverId, "daemon");
      await expectHostNoDaemonLifecycleRow(page);
      await expectRetiredSidebarSectionsAbsent(page);
    });

    await test.step("restart recovery defaults off and persists opt-in and custom prompt", async () => {
      await openSettingsHost(page, serverId);
      await openHostSection(page, serverId, "daemon");
      await expectRestartRecoveryEnabled(page, false);
      await setRestartRecoveryEnabled(page, true);
      await page.reload();
      await expectRestartRecoveryEnabled(page, true);
      await expectRestartRecoveryPrompt(page, "Resume working.");
      await editRestartRecoveryPrompt(page, "Continue the interrupted work.");
      await setRestartRecoveryEnabled(page, false);
      await page.reload();
      await expectRestartRecoveryEnabled(page, false);
      await setRestartRecoveryEnabled(page, true);
      await expectRestartRecoveryPrompt(page, "Continue the interrupted work.");
      await editRestartRecoveryPrompt(page, "Resume working.");
    });

    await test.step("earlier host addresses open the host's Connection page", async () => {
      for (const address of [
        `/settings/hosts/${encodeURIComponent(serverId)}`,
        `/settings/device-hosts/${encodeURIComponent(serverId)}`,
        "/settings/hosts",
      ]) {
        await page.goto(address);
        await expectHostConnectionPage(page, serverId);
        await expectSettingsHeader(page, "Connection");
        await expectHostLabelDisplayed(page);
      }
      await expectHostActionCards(page, serverId);
    });

    await test.step("provider page loads on cold visit and reports missing providers", async () => {
      await gotoProviderPage(page, serverId, "claude");
      await expectProviderPageLoaded(page, "Claude");
      await gotoProviderPage(page, serverId, "not-a-provider");
      await expectProviderNotOnHost(page);
    });
  });

  test("Add host entry points, direct Form/URI conversion, smart paste, and connections", async ({
    page,
  }) => {
    await gotoAppShell(page);

    await test.step("sidebar Add host preserves caller and stays closed after theme toggle", async () => {
      await expect(page).toHaveURL(/\/new(?:\?|$)/);
      const originalUrl = page.url();
      await openSidebarAddHost(page);
      await expect(page).toHaveURL(originalUrl);
      await page.getByRole("button", { name: "Close", exact: true }).click();
      await expect(
        page.getByRole("button", { name: "Direct connection", exact: true }),
      ).toBeHidden();
      await page.keyboard.press("Control+Alt+t");
      await expect(
        page.getByRole("button", { name: "Direct connection", exact: true }),
      ).toBeHidden();
      await expect(page).toHaveURL(originalUrl);
    });

    await test.step("relay and direct fields are editable and Space toggles Use SSL", async () => {
      await openSidebarAddHost(page);
      await selectHostConnectionType(page, "relay");
      await expect(page.getByTestId("pair-link-input")).toBeEditable();
      await page.getByTestId("pair-link-cancel").click();

      await selectHostConnectionType(page, "direct");
      await expect(page.getByTestId("direct-host-input")).toBeEditable();
      await expect(page.getByTestId("direct-port-input")).toBeEditable();
      await expect(page.getByTestId("direct-password-input")).toBeEditable();

      const checkbox = page.getByRole("checkbox", { name: "Use SSL", exact: true });
      const initial = await checkbox.isChecked();
      await checkbox.focus();
      await checkbox.press("Space");
      await expect(checkbox).toBeChecked({ checked: !initial });
      await expect(checkbox).toBeFocused();
      await checkbox.press("Space");
      await expect(checkbox).toBeChecked({ checked: initial });
      // The method picker behind this form may still be closing, with a Close button of its own.
      await page
        .getByTestId("add-host-modal-layer")
        .getByRole("button", { name: "Close", exact: true })
        .click();
      await expect(
        page.getByRole("button", { name: "Direct connection", exact: true }),
      ).toBeHidden();
    });

    await test.step("sidebar Add host completes without navigating", async () => {
      const originalUrl = page.url();
      await openSidebarAddHost(page);
      await selectHostConnectionType(page, "direct");
      await fillDirectHostAddress(page, "127.0.0.1", String(getE2EDaemonPort()));
      await connectDirectHost(page);
      await expect(page).toHaveURL(originalUrl);
      await expect(page.getByRole("button", { name: "Hosts", exact: true })).toBeVisible();
    });

    await test.step("New workspace Add host preserves prompt after connecting", async () => {
      await openGlobalNewWorkspaceComposer(page);
      await fillNewWorkspaceDraft(page, "Keep this unfinished prompt while I add a host.");
      const originalUrl = page.url();
      await page.getByTestId("host-picker-trigger").click();
      await page.getByRole("option", { name: "Add host", exact: true }).click();
      await expect(page).toHaveURL(originalUrl);
      await selectHostConnectionType(page, "direct");
      await fillDirectHostAddress(page, "127.0.0.1", String(getE2EDaemonPort()));
      await connectDirectHost(page);
      await expect(page).toHaveURL(originalUrl);
      await expectNewWorkspaceDraft(page, "Keep this unfinished prompt while I add a host.");
    });

    await test.step("Settings Add host opens saved host detail", async () => {
      await openSettings(page);
      await addDirectHostFromSettings(page, {
        host: "127.0.0.1",
        port: Number(getE2EDaemonPort()),
      });
      await expectHostConnectionPage(page, getServerId());
    });

    await test.step("direct connection converts between Form and URI modes", async () => {
      await openAddHostFlow(page);
      await expectAddHostMethodOptions(page);
      await selectHostConnectionType(page, "direct");
      await expectDirectConnectionMode(page, "Form");

      await fillDirectHostAddress(page, "example.paseo.test", "7443");
      await toggleDirectHostSsl(page);
      await selectDirectConnectionMode(page, "URI");
      await expectDirectHostUriValue(page, "tcp://example.paseo.test:7443?ssl=true");

      await fillDirectHostUri(
        page,
        "tcp://example.paseo.test:7443?ssl=true&password=shared-secret",
      );
      await selectDirectConnectionMode(page, "Form");
      await expectDirectHostFormValues(page, {
        host: "example.paseo.test",
        port: "7443",
        password: "shared-secret",
      });
      await expectDirectHostSslEnabled(page);
      await expectDirectHostUriHidden(page);

      const link = "relay://relay.paseo.test:443/srv_e2e_pairing?key=daemon-key&ssl=true";
      await pasteIntoDirectHost(page, link);
      await expectDirectConnectionMode(page, "URI");
      await expectDirectHostUriValue(page, link);
      await expectDirectFormModeDisabled(page);
    });

    await test.step("direct connection connects to a URI with Host blank", async () => {
      await page.keyboard.press("Escape");
      await openAddHostFlow(page);
      await selectHostConnectionType(page, "direct");
      await selectDirectConnectionMode(page, "URI");
      await fillDirectHostUri(page, `tcp://127.0.0.1:${getE2EDaemonPort()}`);
      await connectDirectHost(page);
    });

    await test.step("direct connection connects to an edited URI instead of the form", async () => {
      await openAddHostFlow(page);
      await selectHostConnectionType(page, "direct");
      await fillDirectHostAddress(page, "127.0.0.1", "9");
      await selectDirectConnectionMode(page, "URI");
      await expectDirectHostUriValue(page, "tcp://127.0.0.1:9");
      await fillDirectHostUri(page, `tcp://127.0.0.1:${getE2EDaemonPort()}`);
      await connectDirectHost(page);
    });

    await test.step("direct connection form smart-fills on paste without disrupting manual typing", async () => {
      await openAddHostFlow(page);
      await selectHostConnectionType(page, "direct");
      await expectDirectConnectionMode(page, "Form");

      await pasteClipboardIntoDirectField(page, "Host", "localhost:6768");
      await expectDirectHostFormValues(page, { host: "localhost", port: "6768", password: "" });
      await expectDirectHostSslDisabled(page);

      await pasteClipboardIntoDirectField(page, "Host", "https://myhost.ts.net:7443/");
      await expectDirectHostFormValues(page, { host: "myhost.ts.net", port: "7443", password: "" });
      await expectDirectHostSslEnabled(page);

      await pasteClipboardIntoDirectField(
        page,
        "Host",
        "tcp://100.91.42.18:6769?ssl=false&password=my%20secret",
      );
      await expectDirectHostFormValues(page, {
        host: "100.91.42.18",
        port: "6769",
        password: "my secret",
      });
      await expectDirectHostSslDisabled(page);

      await pasteClipboardIntoDirectField(page, "Host", "https://tunnel.example.test");
      await expectDirectHostFormValues(page, {
        host: "tunnel.example.test",
        port: "443",
        password: "my secret",
      });
      await expectDirectHostSslEnabled(page);

      await typeDirectHostCharacters(page, "2001:1234::1");
      await expectDirectHostFormValues(page, {
        host: "2001:1234::1",
        port: "443",
        password: "my secret",
      });

      await pasteIntoMiddleOfDirectHost(page, "example.com", 2, "sub:9000");
      await expectDirectHostFormValues(page, {
        host: "exsub:9000ample.com",
        port: "443",
        password: "my secret",
      });

      await pasteClipboardIntoDirectField(page, "Host", "tcp://second.example.test:7443");
      await expectDirectHostFormValues(page, {
        host: "second.example.test",
        port: "7443",
        password: "",
      });
      await expectDirectHostSslDisabled(page);

      await expectDirectHostSslDisabled(page);
      await typeDirectHostCharacters(page, "https://typed.example.test:7443");
      await toggleDirectHostSsl(page);
      await expectDirectHostFormValues(page, {
        host: "typed.example.test",
        port: "7443",
        password: "",
      });
      await expectDirectHostSslEnabled(page);

      await pasteClipboardIntoDirectField(page, "Port", "hetzner.tail8a2f.ts.net:6768");
      await expectDirectHostFormValues(page, {
        host: "hetzner.tail8a2f.ts.net",
        port: "6768",
        password: "",
      });

      await pasteClipboardIntoDirectField(page, "Host", `http://127.0.0.1:${getE2EDaemonPort()}/`);
      await expectDirectHostFormValues(page, {
        host: "127.0.0.1",
        port: String(getE2EDaemonPort()),
        password: "",
      });
      await expectDirectHostSslDisabled(page);
      await connectDirectHost(page);
    });
  });

  test("direct connection sends password in URI and asks again when wrong", async ({ page }) => {
    const password = "e2e uri password";
    const daemon = await startIsolatedHostDaemon("srv_e2e_uri_password_host", {
      environment: { PASEO_PASSWORD: password },
    });
    try {
      await gotoAppShell(page);
      await openSettings(page);

      await test.step("a URI with the password connects with one tap", async () => {
        await openAddHostFlow(page);
        await selectHostConnectionType(page, "direct");
        await selectDirectConnectionMode(page, "URI");
        await fillDirectHostUri(
          page,
          `tcp://127.0.0.1:${daemon.port}?password=${encodeURIComponent(password)}`,
        );
        await connectDirectHost(page);
      });

      await test.step("a wrong password asks for the host's password inline", async () => {
        await openAddHostFlow(page);
        await selectHostConnectionType(page, "direct");
        await selectDirectConnectionMode(page, "URI");
        await fillDirectHostUri(page, `tcp://127.0.0.1:${daemon.port}?password=wrong`);
        await connectDirectHostExpectingPassword(page, `127.0.0.1:${daemon.port}`);
        await fillDirectHostPromptPassword(page, password);
        await connectDirectHost(page);
      });
    } finally {
      await daemon.close();
    }
  });

  test("a failed remote daemon update remains visible in the host UI", async ({
    page,
    outdatedDaemon,
  }) => {
    await seedSavedSettingsHosts(page, [outdatedDaemon]);
    await page.reload();
    await openSettings(page);
    await openSettingsHost(page, outdatedDaemon.serverId);
    await openHostSection(page, outdatedDaemon.serverId, "daemon");

    page.once("dialog", (dialog) => dialog.accept());
    const updateButton = page.getByTestId("host-page-update-button");
    await updateButton.click();

    await expect(
      updateButton.filter({ hasText: /Preparing update|Downloading packages|Installing/ }),
    ).toBeDisabled();

    const updateFailure = page.getByTestId("host-page-update-error");
    await expect(updateFailure).toBeVisible();
    await expect(updateFailure).toContainText("Update failed");
    await expect(updateFailure).toContainText("Failed to update the daemon:");
    await expect(updateButton).toBeEnabled();
  });

  test("a saved host rejected for its password reconnects in place from its settings page", async ({
    page,
  }) => {
    const password = "e2e host password";
    const daemon = await startIsolatedHostDaemon("srv_e2e_password_host", {
      environment: { PASEO_PASSWORD: password },
    });
    try {
      await seedSavedSettingsHosts(page, [
        {
          serverId: getServerId(),
          label: TEST_HOST_LABEL,
          endpoint: `127.0.0.1:${getE2EDaemonPort()}`,
        },
        {
          serverId: daemon.serverId,
          label: "Password host",
          endpoint: `127.0.0.1:${daemon.port}`,
        },
      ]);
      await page.reload();
      await openSettings(page);

      await test.step("background refusal stays quiet until the host page is opened", async () => {
        await expectNoHostRefusalSheet(page);
        await pressSettingsHost(page, daemon.serverId);
        await expectHostRefusalSheet(page, {
          title: "Password required",
          hostLabel: "Password host",
        });
      });

      await test.step("dismissing leaves an inline password prompt that reopens the sheet", async () => {
        await dismissHostRefusalSheet(page);
        await expectHostPasswordRefusalInline(page, "Password required");
        await reopenHostPasswordRefusalSheet(page);
      });

      await test.step("a wrong password stays inline and the right password brings the host online", async () => {
        await submitHostRefusalPassword(page, "wrong password");
        await expectHostRefusalPasswordError(page, "Incorrect password");
        await submitHostRefusalPassword(page, password);
        await expectNoHostRefusalSheet(page);
        await expect(page.getByTestId("host-connection-error")).toHaveCount(0);
        await selectSettingsHost(page, daemon.serverId);
        await openHostSection(page, daemon.serverId, "daemon");
        await expectHostOnlineWithoutError(page);
      });
    } finally {
      await daemon.close();
    }
  });

  test("idle agent release changes live, isolates per host, and recovers from save errors", async ({
    page,
  }) => {
    const primaryServerId = getServerId();
    const daemon = await startIsolatedHostDaemon("srv_e2e_idle_agent_release");
    const client = await connectDaemonClient<DaemonClient>({
      clientIdPrefix: "idle-release-settings",
      port: daemon.port,
    });
    const configPath = path.join(daemon.paseoHome, "config.json");
    const originalPid = (await client.getDaemonStatus()).pid;
    const expectLiveSavedSetting = async (enabled: boolean) => {
      const saved = JSON.parse(await readFile(configPath, "utf8"));
      expect(saved.agents.idleRuntimeCleanup).toBe(enabled);
      expect((await client.getDaemonConfig()).config.idleRuntimeCleanup).toBe(enabled);
      expect((await client.reloadDaemonConfig()).restartRequiredPaths).toEqual([]);
      expect((await client.getDaemonStatus()).pid).toBe(originalPid);
    };
    const hosts = [
      {
        serverId: primaryServerId,
        label: TEST_HOST_LABEL,
        endpoint: `127.0.0.1:${getE2EDaemonPort()}`,
      },
      {
        serverId: daemon.serverId,
        label: "Idle release host",
        endpoint: `127.0.0.1:${daemon.port}`,
      },
    ];
    const openHostAgentsInFreshApp = async (serverId: string) => {
      await seedSavedSettingsHosts(page, hosts);
      await page.reload();
      await openSettings(page);
      await selectSettingsHost(page, serverId);
      await openHostSection(page, serverId, "daemon");
    };

    try {
      await test.step("idle agent release starts on, turns off, and reloads without restarting", async () => {
        await openHostAgentsInFreshApp(daemon.serverId);
        await expectIdleAgentRelease(page, true);
        await setIdleAgentRelease(page, false);
        await expectLiveSavedSetting(false);

        await openHostAgentsInFreshApp(daemon.serverId);
        await expectIdleAgentRelease(page, false);
        await expectLiveSavedSetting(false);
        await setIdleAgentRelease(page, true);
        await expectLiveSavedSetting(true);
        await setIdleAgentRelease(page, false);
      });

      await test.step("other hosts keep their own setting", async () => {
        await selectSettingsHost(page, primaryServerId);
        await openHostSection(page, primaryServerId, "daemon");
        await expectIdleAgentRelease(page, true);
        await expectLiveSavedSetting(false);
      });

      await test.step("a failed save stays visible and retry applies it live", async () => {
        await selectSettingsHost(page, daemon.serverId);
        await openHostSection(page, daemon.serverId, "daemon");
        await expectIdleAgentRelease(page, false);
        await setIdleAgentRelease(page, true);

        // A real filesystem failure, with the daemon and RPC path intact.
        await rename(configPath, `${configPath}.saved`);
        await mkdir(configPath);
        await page.getByRole("switch", { name: "Release idle agents" }).click();
        await expect(page.getByTestId("host-page-idle-runtime-cleanup-error")).toContainText(
          "Failed to read",
        );
        await expectIdleAgentRelease(page, true);

        await rm(configPath, { recursive: true });
        await rename(`${configPath}.saved`, configPath);
        await setIdleAgentRelease(page, false);
        await expect(page.getByTestId("host-page-idle-runtime-cleanup-error")).toHaveCount(0);
      });
    } finally {
      await client.close();
      await daemon.close();
    }
  });

  test("an offline host opens on Connection with its daemon pages unavailable", async ({
    page,
  }) => {
    const answeringHost = getServerId();
    const silentHost = "srv_e2e_settings_silent";
    const gate = await installDaemonWebSocketGate(page);
    await gotoAppShell(page);
    await addOfflineHostAndReload(page, { serverId: silentHost, label: "Sleeping horse" });
    await openSettings(page);

    await test.step("a host that never answered", async () => {
      await pressSettingsHost(page, answeringHost);
      await openSettingsHostSection(page, answeringHost, "daemon");
      await pressSettingsHost(page, silentHost);
      await expectHostConnectionPage(page, silentHost);
      await expectDaemonPagesUnavailable(page);

      await clickSettingsBackToWorkspace(page);
      await openSettings(page);
      await expectHostConnectionPage(page, silentHost);
    });

    await test.step("a host that stops answering, until it is back", async () => {
      await pressSettingsHost(page, answeringHost);
      await expectAppRoute(page, buildSettingsHostSectionRoute(answeringHost, "daemon"));
      await expectDaemonPagesAvailable(page);

      await openSettingsSection(page, "general");
      await gate.drop();
      await gate.waitForBlockedConnection();
      await expectDaemonPagesUnavailable(page);
      await pressSettingsHost(page, silentHost);
      await pressSettingsHost(page, answeringHost);
      await expectHostConnectionPage(page, answeringHost);

      gate.restore();
      await expectDaemonPagesAvailable(page);
    });

    await test.step("a host that stops answering while Settings is closed", async () => {
      await openSettingsHostSection(page, answeringHost, "daemon");
      await clickSettingsBackToWorkspace(page);
      await gate.drop();
      await gate.waitForBlockedConnection();
      await openSettings(page);
      await expectHostConnectionPage(page, answeringHost);
      await expectDaemonPagesUnavailable(page);

      gate.restore();
      await expectDaemonPagesAvailable(page);
    });

    await test.step("a link to a page the host has yet to answer for", async () => {
      await keepStorageOnNextLoad(page);
      await page.goto(buildSettingsHostSectionRoute(silentHost, "devices"));
      await expectDevicesNeverLoadedOffline(page);
    });
  });
});

test.describe("Settings host page on a wide touch screen", () => {
  test.use({ viewport: { width: 1400, height: 480 }, hasTouch: true, isMobile: true });

  test("an info tip opened by a tap closes when the pane scrolls or another spot is tapped", async ({
    page,
  }) => {
    await gotoAppShell(page);
    await openSettings(page);
    await openSettingsHost(page, getServerId());

    const infoTip = page
      .getByTestId("host-page-idle-runtime-cleanup-card")
      .getByRole("button", { name: /^About / });
    await infoTip.scrollIntoViewIfNeeded();
    await infoTip.tap();
    await expect(page.getByRole("tooltip")).toBeVisible();

    await infoTip.evaluate((element) => {
      for (let node = element.parentElement; node; node = node.parentElement) {
        if (node.scrollHeight > node.clientHeight) {
          const previous = node.scrollTop;
          node.scrollTop = previous + 40;
          if (node.scrollTop !== previous) return;
        }
      }
      throw new Error("The settings pane has nothing to scroll");
    });
    await expect(page.getByRole("tooltip")).toHaveCount(0);

    await infoTip.tap();
    await expect(page.getByRole("tooltip")).toBeVisible();
    await page.getByTestId("host-page-identity").tap();
    await expect(page.getByRole("tooltip")).toHaveCount(0);
  });
});

// ---------------------------------------------------------------------------
// Compact master-detail, touch gestures, and small phone
// ---------------------------------------------------------------------------

test.describe("Settings — compact master-detail", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("preserves Settings and sidebar continuity across open, close, capsule Settings, workspace taps, and browser Back", async ({
    page,
    withWorkspace,
  }) => {
    const origin = await withWorkspace({ prefix: "settings-sidebar-continuity-" });
    const other = await withWorkspace({ prefix: "settings-sidebar-other-" });
    for (let i = 0; i < 12; i++) await withWorkspace({ prefix: "settings-sidebar-scroll-" });
    await openWorkspace(page, origin);
    await openCompactSidebar(page);
    await expectCompactSidebarOpen(page);
    const originRow = page.getByTestId(
      `sidebar-workspace-row-${getServerId()}:${origin.workspaceId}`,
    );
    await expect(originRow).toHaveAttribute("aria-selected", "true");
    const expectContextPreserved = await captureCompactSidebarContext(page);

    await openSettingsFromCompactSidebar(page);

    // Drill into a detail screen, return to Settings root, then open the sidebar over Settings.
    await openSettingsSection(page, "appearance");
    await goBackInSettings(page);
    await expectCompactSettingsList(page);

    await openCompactSidebarOverSettings(page);
    await expect(originRow).toHaveAttribute("aria-selected", "true");
    await expectContextPreserved();

    // Closing the sidebar reveals Settings right where you left it.
    await closeCompactSidebarToSettings(page);

    // Reopening the sidebar and tapping Settings in the bottom capsule reveals Settings without pushing.
    await openCompactSidebarOverSettings(page);
    await tapSidebarSettingsToRevealSettings(page);

    // Reopening the sidebar and tapping the originating (highlighted) workspace navigates there cleanly.
    await openCompactSidebarOverSettings(page);
    await expect(originRow).toHaveAttribute("aria-selected", "true");
    await openCompactWorkspaceFromSidebar(page, origin);

    // Re-enter Settings from the sidebar, reopen sidebar over Settings, and tap another workspace.
    await openCompactSidebar(page);
    await openSettingsFromCompactSidebar(page);
    await openCompactSidebarOverSettings(page);
    await openCompactWorkspaceFromSidebar(page, other);

    // Browser Back from compact Settings lands cleanly on the workspace without stuck sidebar state.
    await openCompactSidebar(page);
    await openSettingsFromCompactSidebar(page);
    await expect(page.getByTestId("sidebar-close")).toBeHidden();
    await page.goBack();
    await expectAppRoute(page, buildHostWorkspaceRoute(getServerId(), other.workspaceId));
    await expect(page.getByRole("button", { name: "Close sidebar", exact: true })).toBeHidden();
    await expect(
      page.getByRole("button", { name: "Open menu", exact: true }).first(),
    ).toBeInViewport();
    await openCompactSidebar(page);
    await closeCompactSidebar(page);
  });

  test("explicit navigation to the originating workspace from compact Settings does not reopen the sidebar", async ({
    page,
    withWorkspace,
  }) => {
    const workspace = await withWorkspace({ prefix: "settings-explicit-return-" });
    await openWorkspace(page, workspace);
    await openCompactSidebar(page);
    await expectCompactSidebarOpen(page);
    await openSettingsFromCompactSidebar(page);

    await openCommandCenterWithShortcut(page);
    const panel = page.getByTestId("command-center-panel");
    await selectCommandCenterTab(panel, "Workspaces");
    await panel
      .getByTestId(`command-center-workspace-${getServerId()}:${workspace.workspaceId}`)
      .click();

    await expectAppRoute(page, buildHostWorkspaceRoute(getServerId(), workspace.workspaceId));
    await expect(
      page.getByRole("button", { name: "Open menu", exact: true }).first(),
    ).toBeInViewport();
    await expect(
      page.getByRole("button", { name: "Close sidebar", exact: true }),
    ).not.toBeInViewport();
  });

  test("status-grouped compact sidebar keeps the originating workspace selected through Settings", async ({
    page,
    withWorkspace,
  }) => {
    const workspace = await withWorkspace({ prefix: "settings-status-selection-" });
    await openWorkspace(page, workspace);
    await openCompactSidebar(page);
    await expectCompactSidebarOpen(page);
    await selectSidebarStatusGrouping(page);

    const workspaceRow = page.getByTestId(
      `sidebar-workspace-row-${getServerId()}:${workspace.workspaceId}`,
    );
    await expect(workspaceRow).toHaveAttribute("aria-selected", "true");

    await openSettingsFromCompactSidebar(page);
    await openSettingsSection(page, "appearance");
    await goBackInSettings(page);
    await openCompactSidebarOverSettings(page);
    await expect(workspaceRow).toHaveAttribute("aria-selected", "true");
    await closeCompactSidebarToSettings(page);
    await openCompactSidebarOverSettings(page);
    await openCompactWorkspaceFromSidebar(page, workspace);
  });

  test("widening during Settings clears the sidebar origin highlight while keeping compact drawer continuity", async ({
    page,
    withWorkspace,
  }) => {
    const workspace = await withWorkspace({ prefix: "settings-sidebar-resize-" });
    await openWorkspace(page, workspace);
    await openCompactSettings(page, buildHostWorkspaceRoute(getServerId(), workspace.workspaceId));
    await page.setViewportSize({ width: 1000, height: 844 });
    await expect(page.getByTestId("settings-detail-pane")).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await goBackInSettings(page);
    await expectCompactSettingsList(page);
    await openCompactSidebarOverSettings(page);
    await expect(
      page.getByTestId(`sidebar-workspace-row-${getServerId()}:${workspace.workspaceId}`),
    ).toHaveAttribute("aria-selected", "false");
    await closeCompactSidebarToSettings(page);
  });

  test("the compact tab switcher reopens after Settings hides its workspace", async ({ page }) => {
    const workspace = await seedMockAgentWorkspace({
      repoPrefix: "settings-tab-switcher-",
      title: "Compact tab switcher",
    });
    try {
      await openAgentRoute(page, {
        workspaceId: workspace.workspaceId,
        agentId: workspace.agentId,
      });

      const switcher = page.getByTestId("workspace-tab-switcher-trigger").filter({ visible: true });
      const newAgent = page.getByTestId("workspace-tab-switcher-new-agent");
      await switcher.click();
      await expect(newAgent).toBeInViewport();

      // Navigate without dismissing the sheet through its backdrop first.
      await page
        .getByTestId("menu-button")
        .filter({ visible: true })
        .first()
        .dispatchEvent("click");
      await page.getByTestId("sidebar-settings").first().dispatchEvent("click");
      await expectAppRoute(page, buildSettingsRoute());
      await expect(newAgent).toHaveCount(0);

      await openCompactSidebarOverSettings(page);
      await openCompactWorkspaceFromSidebar(page, workspace);
      await expect(switcher).toBeVisible();
      await expect(newAgent).toHaveCount(0);
      await switcher.click();
      await expect(newAgent).toBeInViewport();
    } finally {
      await workspace.cleanup();
    }
  });

  test("opens compact app and host settings and backs through the host to the settings list", async ({
    page,
    withWorkspace,
  }) => {
    const workspace = await withWorkspace({ prefix: "settings-open-project-return-" });
    await gotoAppShell(page);
    await openCompactSettings(page, buildNewWorkspaceRoute({ serverId: getServerId() }));

    await expectSettingsSidebarSections(page, ["general", "about"]);
    await expectCompactSettingsList(page);

    await test.step("open app details and return to the list", async () => {
      await openSettingsSection(page, "about");
      await expectAppRoute(page, buildSettingsSectionRoute("about"));
      await expectDiagnosticsContent(page);
      await expectSettingsSidebarHidden(page);
      await expectSettingsBackButton(page);
      await goBackInSettings(page);
      await expectCompactSettingsList(page);
    });

    await test.step("open a host, then one of its pages, and return the same way", async () => {
      await openCompactSettingsHost(page, getServerId());
      await expectCompactHeaderNamesHost(page, TEST_HOST_LABEL);
      await openSettingsHostSection(page, getServerId(), "connection");
      await expectHostConnectionPage(page, getServerId());
      await goBackInSettings(page);
      await expectCompactHostPages(page, getServerId());

      await openSettingsHostSection(page, getServerId(), "providers");
      await expectCompactHeaderNamesHost(page, TEST_HOST_LABEL);
      await goBackInSettings(page);

      await openSettingsHostSection(page, getServerId(), "daemon");
      await expectSettingsBackButton(page);
      await expectSettingsSidebarHidden(page);
      await goBackInSettings(page);
      await expectCompactHostPages(page, getServerId());
      await goBackInSettings(page);
      await expectAppRoute(page, buildSettingsRoute());
      await expectSettingsSidebarVisible(page);
      await expectSettingsBackButton(page);
      await openCompactSidebarOverSettings(page);
      await closeCompactSidebarToSettings(page);
      await openCompactSidebarOverSettings(page);
      await openCompactWorkspaceFromSidebar(page, workspace);
    });

    await test.step("host picker settings opens Daemon and cog opens the settings list", async () => {
      await page.getByRole("button", { name: "Open menu", exact: true }).click();
      await openPhoneHostsPicker(page);
      await sidebarHostRowButton(page).click();

      await expectAppRoute(page, buildSettingsHostSectionRoute(getServerId(), "daemon"));
      await expect(page.getByText("Daemon", { exact: true }).first()).toBeVisible();

      await goBackInSettings(page);
      await expectCompactHostPages(page, getServerId());
      await goBackInSettings(page);
      await expectCompactSettingsList(page);
      await openCompactSidebarOverSettings(page);

      await openPhoneHostsPicker(page);
      await manageHostsButton(page).click();
      await expectCompactHostsSettingsOpen(page, getServerId());

      await expectCompactSettingsList(page);
      await openCompactSidebarOverSettings(page);
      await openCompactWorkspaceFromSidebar(page, workspace);
    });
  });

  test("removing the last active host returns to welcome after settings closes", async ({
    page,
    withWorkspace,
  }) => {
    const workspace = await withWorkspace({ prefix: "remove-host-compact-" });

    await openWorkspace(page, workspace);
    await openCompactSettings(page, buildHostWorkspaceRoute(getServerId(), workspace.workspaceId));
    await openCompactSettingsHost(page, getServerId());
    await openSettingsHostSection(page, getServerId(), "connection");
    await removeCurrentHostFromSettings(page);
    await expectNoSettingsHost(page, getServerId());
    await closeCompactSettings(page);

    await expect(page).toHaveURL(/\/welcome$/);
    await expect(page.getByTestId("welcome-direct-connection")).toBeVisible();
  });
});

test.describe("Settings — compact touch gestures", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("left-edge swipe opens the sidebar over Settings and swiping it away returns to Settings", async ({
    page,
    withWorkspace,
  }) => {
    const workspace = await withWorkspace({ prefix: "settings-edge-swipe-" });
    await openWorkspace(page, workspace);
    await openCompactSettings(page, buildHostWorkspaceRoute(getServerId(), workspace.workspaceId));
    await expect(page.getByTestId("sidebar-close")).toHaveCount(0);
    await expect(page.getByTestId("sidebar-search")).toBeHidden();

    // Left-edge swipe drags the sidebar open over /settings without leaving /settings.
    await swipeTouchHorizontal(page, { startX: 8, endX: 300 });
    await expectCompactSidebarOpen(page);
    await expect(page.getByTestId("sidebar-close")).toHaveCount(0);
    await expect(page.getByTestId("agent-list-backdrop")).toBeVisible();
    await expectAppRoute(page, buildSettingsRoute());

    // Swiping the sidebar away reveals /settings again.
    await swipeTouchHorizontal(page, { startX: 240, endX: 20 });
    await expect(page.getByTestId("sidebar-search")).toBeHidden();
    await expectCompactSettingsList(page);
  });
});

test.describe("Settings — small phone", () => {
  test.use({ viewport: { width: 360, height: 640 } });

  test("direct connection shows the whole form above Cancel and Connect", async ({ page }) => {
    await gotoAppShell(page);
    await openCompactSidebar(page);
    await openSettingsFromCompactSidebar(page);
    await openAddHostFlow(page);
    await selectHostConnectionType(page, "direct");
    await expectDirectFormFullyVisible(page);
  });
});

// ---------------------------------------------------------------------------
// Shortcuts capture, i18n, and chat toggle/send-shortcut regressions
// ---------------------------------------------------------------------------

test("Settings → Shortcuts capture validates, warns on collisions, and runs the user binding", async ({
  page,
}) => {
  // Linux Chromium is not mac: Toggle command center is Ctrl+K, and Toggle
  // Explorer sidebar is Ctrl+E.
  const commandCenter = "Toggle command center";
  const explorerSidebar = "Toggle Explorer sidebar";
  const modeCycle = "Cycle agent mode";

  await openShortcutSettings(page);

  await test.step("refuses a plain key for a shortcut that only works while typing", async () => {
    await startRebinding(page, modeCycle);
    await pressCapturedKeys(page, "Shift+M");

    const row = shortcutRow(page, modeCycle);
    await expect(row.getByRole("alert")).toHaveText(
      "This shortcut works while typing, so it needs Ctrl, Cmd or Alt.",
    );
    await expect(row.getByText("End with a number from 1 to 9.")).toBeHidden();
    await expect(row.getByRole("button", { name: "Done" })).toBeDisabled();

    await pressCapturedKeys(page, "Backspace", "Control+M");
    await expect(row.getByRole("alert")).toBeHidden();
    await expect(row.getByRole("button", { name: "Done" })).toBeEnabled();

    await cancelRebinding(page, modeCycle);
    await expect(row.getByText("Press shortcut...")).toBeHidden();
  });

  await test.step("warns on a collision on both rows and still saves", async () => {
    await startRebinding(page, commandCenter);
    await pressCapturedKeys(page, "Control+E");
    await expect(shortcutRow(page, commandCenter)).toContainText(`Also used by ${explorerSidebar}`);
    await saveRebinding(page, commandCenter);

    await expect(shortcutRow(page, commandCenter)).toContainText(`Also used by ${explorerSidebar}`);
    await expect(shortcutRow(page, explorerSidebar)).toHaveCount(1);
    await expect(shortcutRow(page, explorerSidebar)).toContainText(`Also used by ${commandCenter}`);
  });

  await test.step("runs the user's shortcut, not the default it shares keys with", async () => {
    await page.keyboard.press("Control+E");
    await expect(page.getByTestId("command-center-panel")).toBeVisible();
  });
});

test("Settings → Shortcuts search filters live and stays out of recording", async ({ page }) => {
  const commandCenter = "Toggle command center";
  const search = shortcutSearch(page);

  await openShortcutSettings(page);

  await test.step("finds shortcuts by name, note, section and keys", async () => {
    await expect(search).not.toBeFocused();
    await expect(shortcutRow(page, "Show keyboard shortcuts")).toContainText(
      "Available when focus is not in a text field or terminal.",
    );

    await searchShortcuts(page, "commit");
    await expectShortcutRows(page, ["Commit", "Commit & Push", "Commit, Push & Create PR"]);

    await searchShortcuts(page, "terminal");
    await expectShortcutRows(page, ["Show keyboard shortcuts", "New terminal"]);

    await searchShortcuts(page, "layout");
    await expectShortcutRows(page, [
      "Toggle left sidebar",
      "Toggle Explorer sidebar",
      "Toggle both sidebars",
      "Toggle focus mode",
    ]);

    await searchShortcuts(page, "ctrl k");
    await expectShortcutRows(page, [commandCenter]);
  });

  await test.step("Escape clears the search, then does nothing", async () => {
    await search.press("Escape");
    await expect(search).toHaveValue("");
    await expect(search).toBeFocused();
    await expect(shortcutRow(page, "Search files")).toBeVisible();

    await search.press("Escape");
    await expect(search).toBeFocused();
    await expect(page.getByTestId("settings-sidebar")).toBeVisible();
  });

  await test.step("recording takes every key, and focusing the search cancels it", async () => {
    await searchShortcuts(page, "ctrl k");
    await startRebinding(page, commandCenter);
    await pressCapturedKeys(page, "Escape", "j");
    await expect(shortcutRow(page, commandCenter)).toContainText("EscJ");
    await expect(search).toHaveValue("ctrl k");

    await search.click();
    await expect(shortcutRow(page, commandCenter)).toContainText("Ctrl+K");
    await expect(
      shortcutRow(page, commandCenter).getByRole("button", { name: "Cancel" }),
    ).toBeHidden();
    await search.press("End");
    await search.pressSequentially("x");
    await expect(search).toHaveValue("ctrl kx");
  });

  await test.step("a rebound or cleared row stays until the query changes", async () => {
    await searchShortcuts(page, "ctrl k");
    await expect(resetAllShortcuts(page)).toBeHidden();
    await startRebinding(page, commandCenter);
    await pressCapturedKeys(page, "Control+Alt+Shift+K");
    await saveRebinding(page, commandCenter);
    await expectShortcutRows(page, [commandCenter]);
    await expect(shortcutRow(page, commandCenter)).toContainText("Ctrl+Alt+Shift+K");

    await searchShortcuts(page, "shift alt ctrl k");
    await expectShortcutRows(page, [commandCenter]);
    await clearShortcut(page, commandCenter);
    await expect(shortcutRow(page, commandCenter)).toContainText("Not set");

    await searchShortcuts(page, "ctrl alt shift k");
    await expect(page.getByText('No shortcuts match "ctrl alt shift k"')).toBeVisible();
    await expectShortcutRows(page, []);
  });

  await test.step("Reset all stays in reach with no results", async () => {
    await searchShortcuts(page, "ctrl k");
    await expectShortcutRows(page, []);
    await resetAllShortcuts(page).click();
    await expect(resetAllShortcuts(page)).toBeHidden();
    await expectShortcutRows(page, [commandCenter]);
  });

  await test.step("a row that Reset all brought back stays when it is edited", async () => {
    await clearShortcut(page, commandCenter);
    await expect(resetAllShortcuts(page)).toBeVisible();
    await expect(shortcutRow(page, commandCenter)).toContainText("Not set");
  });

  await test.step("Escape leaves Settings once nothing is focused", async () => {
    await page.getByTestId("settings-detail-header-title").click();
    await expect(search).not.toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("settings-sidebar")).toBeHidden();
  });
});

test.describe("Settings i18n", () => {
  test("language selector translates General, sidebar, schedules, tooltips, and host sections", async ({
    page,
    withWorkspace,
  }) => {
    test.setTimeout(180_000);
    const serverId = getServerId();
    await withWorkspace({ prefix: "settings-i18n-" });

    await gotoAppShell(page);
    const workspacesTitle = page.getByTestId("sidebar-workspaces-section-header-title");
    await expect(workspacesTitle).toHaveText("Workspaces", { timeout: 30_000 });

    await test.step("French translates the sidebar Workspaces header and tooltip", async () => {
      await openSettings(page);
      await openSettingsSection(page, "general");
      await page.getByRole("button", { name: "System", exact: true }).click();
      await page.getByRole("menuitem", { name: "Français - French", exact: true }).click();
      await expect(page.getByRole("navigation", { name: "Paramètres" })).toBeVisible();

      await gotoAppShell(page);
      await expect(workspacesTitle).toHaveText("Espaces de travail", { timeout: 30_000 });
      const displayPreferences = page.getByLabel("Préférences d’affichage", { exact: true });
      await expect(displayPreferences).toBeVisible();
      await displayPreferences.hover();
      await expect(page.getByRole("tooltip")).toHaveText("Préférences d’affichage");

      await openSettings(page);
      await page.getByRole("button", { name: /^Français(?:\s+-|$)/ }).click();
      await page.getByRole("menuitem", { name: /^English(?:\s+-|$)/ }).click();
      await expect(page.getByText("Language", { exact: true }).first()).toBeVisible();
    });

    await test.step("Korean translates General, sidebar Schedules, and Command Center", async () => {
      await page.getByRole("button", { name: "English", exact: true }).click();
      await page.getByRole("menuitem", { name: "한국어 - Korean", exact: true }).click();
      await expect(page.getByText("언어", { exact: true }).first()).toBeVisible();

      await clickSettingsBackToWorkspace(page);
      await expect(page.getByRole("button", { name: "예약", exact: true })).toBeVisible();
      await runCommandCenterItem(page, "예약");
      await expect(page).toHaveURL(/\/schedules/);

      await openSettings(page);
      await page.getByRole("button", { name: "한국어", exact: true }).click();
      await page.getByRole("menuitem", { name: "English - 영어", exact: true }).click();
      await expect(page.getByText("Language", { exact: true }).first()).toBeVisible();
    });

    await test.step("Russian translates workspace archiving", async () => {
      await openSettingsSection(page, "general");
      await page.getByRole("button", { name: "English", exact: true }).click();
      await page.getByRole("menuitem", { name: "Русский - Russian", exact: true }).click();
      await expect(page.getByText("Язык", { exact: true }).first()).toBeVisible();

      await openHostSection(page, serverId, "workspaces");
      await expect(
        page.getByRole("switch", { name: "Архивировать рабочие пространства после слияния PR" }),
      ).toBeVisible();
      await expect(
        page
          .getByTestId("host-page-auto-archive-merged-workspaces-card")
          .getByText("без незафиксированных изменений"),
      ).toBeVisible();

      await page
        .getByTestId("settings-sidebar")
        .getByRole("button", { name: "Основные", exact: true })
        .click();
      await page.getByRole("button", { name: /^Русский(?:\s+-|$)/ }).click();
      await page.getByRole("menuitem", { name: /^English(?:\s+-|$)/ }).click();
      await expect(page.getByText("Language", { exact: true }).first()).toBeVisible();
    });

    await test.step("Simplified Chinese translates General, sidebar, and Chat & panes", async () => {
      await page.getByRole("button", { name: "English", exact: true }).click();
      await page
        .getByRole("menuitem", { name: "简体中文 - Simplified Chinese", exact: true })
        .click();
      await expect(page.getByText("语言", { exact: true }).first()).toBeVisible();

      const sidebar = page.getByTestId("settings-sidebar");
      for (const name of ["提供商", "工作区", "终端", "守护进程"]) {
        await expect(sidebar.getByRole("button", { name, exact: true })).toBeVisible();
      }
      await sidebar.getByRole("button", { name: "聊天与面板", exact: true }).click();
      await expect(page.getByText("默认发送", { exact: true }).first()).toBeVisible();
      await expect(page.getByText(/智能体运行时，Enter/).first()).toBeVisible();
      await page.getByRole("button", { name: "发送快捷键: Enter", exact: true }).click();
      const modifiedEnter = page.getByRole("menuitem", { name: /^(Ctrl|⌘)\+Enter$/ });
      const shortcut = await modifiedEnter.innerText();
      await modifiedEnter.click();
      await expect(
        page.getByText(`智能体运行时，${shortcut} 会引导当前回合。Enter 会插入换行。`, {
          exact: true,
        }),
      ).toBeVisible();
      await sidebar.getByRole("button", { name: "通用", exact: true }).click();

      await page.getByRole("button", { name: "简体中文", exact: true }).click();
      await page.getByRole("menuitem", { name: "English - 英语", exact: true }).click();
      await expect(page.getByText("Language", { exact: true }).first()).toBeVisible();
    });
  });

  test.describe("Korean schedule creation", () => {
    test.use({ locale: "ko-KR", timezoneId: "Asia/Seoul" });

    test("shows the selected cadence in Korean and preserves the cron expression", async ({
      page,
    }) => {
      await gotoAppShell(page);
      await page.getByTestId("sidebar-schedules").click();
      const create = page.getByTestId("schedules-empty-new");
      await expect(create).toHaveText("새 예약");
      await create.click();
      await page.getByTestId("schedule-cadence-preset-trigger").click();
      await page.getByText("평일 오전 9시", { exact: true }).click();
      await expect(page.getByTestId("cadence-cron-expression")).toHaveValue("0 9 * * 1-5");
      await expect(page.getByText("평일 09:00 (Asia/Seoul)", { exact: true })).toBeVisible();
      await expect(page.getByTestId("schedule-form-submit")).toHaveText("예약 만들기");
    });
  });
});

test.describe("Settings toggle, route focus, and send shortcuts", () => {
  test.describe.configure({ timeout: 180_000 });

  test("toggling settings preserves workspace tab, composer draft, and agent route focus across reload", async ({
    page,
  }) => {
    const serverId = getServerId();
    const workspace = await seedWorkspace({ repoPrefix: "settings-toggle-tab-" });

    try {
      const firstAgent = await createMockIdleAgent(workspace.client, {
        cwd: workspace.repoPath,
        workspaceId: workspace.workspaceId,
        title: `settings-toggle-a-${Date.now()}`,
      });
      const secondAgent = await createMockIdleAgent(workspace.client, {
        cwd: workspace.repoPath,
        workspaceId: workspace.workspaceId,
        title: `settings-toggle-b-${Date.now()}`,
      });

      await openWorkspaceWithAgents(page, [firstAgent, secondAgent]);
      await waitForTabBar(page);
      await expectAgentTabActive(page, secondAgent.id);

      await test.step("preserves composer draft and active tab when toggling Settings", async () => {
        await openComposerTab(page, firstAgent.id);
        await openComposerTab(page, secondAgent.id);
        const input = page.getByRole("textbox", { name: "Message agent..." });
        await input.fill("Keep this short draft in the composer");

        await pressSettingsToggleShortcut(page);
        await expect(page).toHaveURL(/\/settings\/general$/);
        await openSettingsSection(page, "chat");

        const defaultSendTrigger = page.getByRole("button", {
          name: "Default send: Steer",
          exact: true,
        });
        await expect(defaultSendTrigger).toBeVisible();
        await expect(page.getByRole("menuitem", { name: "Queue", exact: true })).toHaveCount(0);

        await defaultSendTrigger.click();
        await expect(page.getByRole("menuitem", { name: "Steer", exact: true })).toHaveAttribute(
          "aria-checked",
          "true",
        );
        await page.getByRole("menuitem", { name: "Queue", exact: true }).click();
        const queuedDefaultSendTrigger = page.getByRole("button", {
          name: "Default send: Queue",
          exact: true,
        });
        await expect(queuedDefaultSendTrigger).toBeVisible();

        await queuedDefaultSendTrigger.click();
        await page.getByRole("menuitem", { name: "Interrupt", exact: true }).click();
        await expect(
          page.getByRole("button", { name: "Default send: Interrupt", exact: true }),
        ).toBeVisible();

        await pressSettingsToggleShortcut(page);
        await expect(page).toHaveURL(buildHostWorkspaceRoute(serverId, workspace.workspaceId));
        await waitForTabBar(page);
        await expectAgentTabActive(page, secondAgent.id);
        await expectComposerText(input, "Keep this short draft in the composer");

        await page.reload();
        await waitForTabBar(page);
        await expectAgentTabActive(page, secondAgent.id);

        await pressSettingsToggleShortcut(page);
        await openSettingsSection(page, "chat");
        await expect(
          page.getByRole("button", { name: "Default send: Interrupt", exact: true }),
        ).toBeVisible();
        await pressSettingsToggleShortcut(page);
        await waitForTabBar(page);
        await expectAgentTabActive(page, secondAgent.id);
      });

      await test.step("refresh after navigating between agent routes keeps the latest agent focused", async () => {
        await openAgentRouteAndExpectFocused({
          page,
          serverId,
          workspaceId: workspace.workspaceId,
          agentId: firstAgent.id,
        });
        await openAgentRouteAndExpectFocused({
          page,
          serverId,
          workspaceId: workspace.workspaceId,
          agentId: secondAgent.id,
        });

        for (let attempt = 0; attempt < 5; attempt += 1) {
          await page.reload();
          await waitForTabBar(page);
          await expectAgentTabActive(page, secondAgent.id);
        }
      });
    } finally {
      await workspace.cleanup();
    }
  });

  test("send shortcut selection persists and controls the composer", async ({ page }) => {
    const workspace = await seedWorkspace({ repoPrefix: "send-shortcut-" });
    const modifierLabel = process.platform === "darwin" ? "⌘" : "Ctrl";
    try {
      const agent = await createMockIdleAgent(workspace.client, {
        cwd: workspace.repoPath,
        workspaceId: workspace.workspaceId,
        title: "Send shortcut",
      });
      await openAgentRouteAndExpectFocused({
        page,
        serverId: getServerId(),
        workspaceId: workspace.workspaceId,
        agentId: agent.id,
      });
      await openComposerTab(page, agent.id);
      const composer = page.getByRole("textbox", { name: "Message agent..." });

      await test.step("Enter sends by default", async () => {
        await sendDraftWithShortcut(page, "Default Enter submission", "Enter");
      });

      await test.step("choose the explicit modifier shortcut and retain it after reload", async () => {
        await pressSettingsToggleShortcut(page);
        await openSettingsSection(page, "chat");
        await expect(
          page.getByRole("button", { name: "Send shortcut: Enter", exact: true }),
        ).toBeVisible();
        await page.getByRole("button", { name: "Send shortcut: Enter", exact: true }).click();
        await expect(page.getByRole("menuitem")).toHaveText(["Enter", `${modifierLabel}+Enter`]);
        await page.getByRole("menuitem", { name: `${modifierLabel}+Enter`, exact: true }).click();
        await page.reload();
        await expect(
          page.getByRole("button", { name: `Send shortcut: ${modifierLabel}+Enter`, exact: true }),
        ).toBeVisible();
        await pressSettingsToggleShortcut(page);
        await expect(composer).toBeVisible();
      });

      await test.step("Enter and Shift+Enter keep editing; modifier Enter sends", async () => {
        await composer.fill("First line");
        await composer.press("Enter");
        await expectComposerText(composer, "First line\n");
        await composer.press("Shift+Enter");
        await expectComposerText(composer, "First line\n\n");
        await sendDraftWithShortcut(page, "Sent with Control", "Control+Enter");
        await sendDraftWithShortcut(page, "Sent with Command", "Meta+Enter");
      });

      await test.step("switch back to Enter without changing the default send behavior", async () => {
        await pressSettingsToggleShortcut(page);
        await openSettingsSection(page, "chat");
        await selectSendingOption(page, "Send shortcut", "Enter");
        await pressSettingsToggleShortcut(page);
        await composer.fill("Shift still edits");
        await composer.press("Shift+Enter");
        await expectComposerText(composer, "Shift still edits\n");
        await sendDraftWithShortcut(page, "Restored Enter submission", "Enter");
      });
    } finally {
      await workspace.cleanup();
    }
  });

  test("modifier send shortcut follows Queue while an agent runs", async ({ page }) => {
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "running-send-shortcut-",
      title: "Running send shortcut",
      model: "one-minute-stream",
    });
    const modifierLabel = process.platform === "darwin" ? "⌘" : "Ctrl";
    try {
      await openAgentRoute(page, agent);
      await expect(page.getByRole("textbox", { name: "Message agent..." })).toBeVisible();
      await pressSettingsToggleShortcut(page);
      await openSettingsSection(page, "chat");
      await selectSendingOption(page, "Send shortcut", `${modifierLabel}+Enter`);
      await selectSendingOption(page, "Default send", "Queue");
      await pressSettingsToggleShortcut(page);
      await sendDraftWithShortcut(page, "Stay running while I write a follow-up", "Control+Enter");
      await expect(page.getByRole("button", { name: "Stop agent", exact: true })).toBeVisible();
      const composer = page.getByRole("textbox", { name: "Message agent..." });
      await composer.fill("Follow-up");
      await composer.press("Enter");
      await expectComposerText(composer, "Follow-up\n");
      await composer.press("Control+Enter");
      await expectComposerText(composer, "");
      await expect(page.getByText("Follow-up", { exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "Send queued message" })).toHaveCount(1);
    } finally {
      await agent.cleanup();
    }
  });
});
