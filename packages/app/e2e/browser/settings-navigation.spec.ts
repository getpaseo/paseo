import { writeFile } from "node:fs/promises";
import { test, expect } from "../support/fixtures";
import {
  buildHostWorkspaceRoute,
  buildNewWorkspaceRoute,
  buildSettingsHostSectionRoute,
  buildSettingsRoute,
  buildSettingsSectionRoute,
} from "@/utils/host-routes";
import { openCompactSidebar } from "../support/helpers/usage-sidebar-item";
import { gotoAppShell, openSettings } from "../support/helpers/app";
import { getE2EDaemonPort } from "../support/helpers/daemon-port";
import {
  closeCompactSettings,
  closeCompactSidebarToSettings,
  captureCompactSidebarReturn,
  openCompactSidebarOverSettings,
  openCompactWorkspaceFromSidebar,
  openSettingsFromCompactSidebar,
  swipeTouchHorizontal,
  tapSidebarSettingsToRevealSettings,
  captureCompactSidebarContext,
  expectCompactSidebarOpen,
  closeCompactSidebar,
  scrollSettingsSidebarToEnd,
  revealSettingsSidebarSection,
  expectSettingsSidebarScrollSettled,
  scrollSettingsSidebarUp,
  selectSettingsHostSectionsRapidly,
  expectSettingsSidebarScrollOffset,
  scrollSettingsDetailDown,
  expectSettingsDetailScrollOffset,
  openSettingsSection,
  changeSettingsSyntaxTheme,
  revealSettingsSyntaxTheme,
  expectSettingsSyntaxColorChanged,
  changeSettingsTypography,
  normalizeSettingsFontSizes,
  changeSettingsInterfaceFontSizeKeepingSidebarPosition,
  expectSettingsHeader,
  openAddHostFlow,
  selectHostConnectionType,
  selectDirectConnectionMode,
  expectDirectConnectionMode,
  expectDirectFormModeDisabled,
  connectDirectHost,
  connectDirectHostExpectingPassword,
  pasteIntoDirectHost,
  pasteClipboardIntoDirectField,
  pasteIntoMiddleOfDirectHost,
  typeDirectHostCharacters,
  fillDirectHostPromptPassword,
  openCompactSettings,
  expectCompactSettingsList,
  expectSettingsSidebarVisible,
  expectSettingsSidebarHidden,
  expectSettingsSidebarSections,
  goBackInSettings,
  expectSettingsBackButton,
  clickSettingsBackToWorkspace,
  verifyLegacyHostSettingsRedirect,
  openCompactSettingsHost,
  expectAddHostMethodOptions,
  fillDirectHostUri,
  expectDirectHostFormValues,
  expectDirectHostSslEnabled,
  expectDirectHostSslDisabled,
  fillDirectHostAddress,
  toggleDirectHostSsl,
  expectDirectHostUriValue,
  expectDirectHostUriHidden,
  expectDirectFormFullyVisible,
  expectDiagnosticsContent,
  expectAboutContent,
  expectGeneralContent,
  expectAppearanceContent,
  seedSavedSettingsHosts,
  selectSettingsHost,
  expectSettingsHostPickerLabel,
  openClientHostSettings,
  openSettingsHostSection,
  removeCurrentHostFromSettings,
  openSidebarHostPicker,
  sidebarHostRowButton,
  activateSidebarHostSettingsWithKeyboard,
  bindCommandCenterToEnter,
} from "../support/helpers/settings";
import { expectHostsSettingsOpen, manageHostsButton } from "../support/helpers/hosts";
import { getServerId } from "../support/helpers/server-id";
import { startIsolatedHostDaemon } from "../support/helpers/isolated-host-daemon";
import { expectAppRoute } from "../support/helpers/route-assertions";
import {
  openCommandCenterWithShortcut,
  selectCommandCenterTab,
} from "../support/helpers/command-center";
import { selectSidebarStatusGrouping } from "../support/helpers/sidebar";
import { clickNewChat, gotoWorkspace } from "../support/helpers/launcher";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { openPhoneHostsPicker } from "../support/helpers/phone-sidebar";

async function openWorkspace(
  page: import("@playwright/test").Page,
  workspace: { workspaceId: string },
) {
  await page.goto(buildHostWorkspaceRoute(getServerId(), workspace.workspaceId));
  await expect(page.getByTestId("menu-button")).toBeVisible();
}

test.describe("Settings sidebar scroll position", () => {
  test.use({ viewport: { width: 1000, height: 500 } });

  test("clamps after resizing and starts a fresh visit at the top", async ({ page }) => {
    await gotoAppShell(page);
    await openSettings(page);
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

  test("updates typography and normalizes font sizes in one Appearance visit", async ({ page }) => {
    await gotoAppShell(page);
    await openSettings(page);
    await openSettingsSection(page, "appearance");

    await test.step("change the syntax theme without losing the detail scroll", async () => {
      const { offset, keywordColor } = await revealSettingsSyntaxTheme(page);
      await changeSettingsSyntaxTheme(page, "Dracula");
      await expectSettingsDetailScrollOffset(page, offset);
      await expectSettingsSyntaxColorChanged(page, keywordColor);
    });

    await test.step("apply valid font edits to Settings and the preview", async () => {
      await changeSettingsTypography(page);
    });

    await test.step("normalize out-of-range and empty font sizes on commit", async () => {
      await normalizeSettingsFontSizes(page);
    });
  });

  test("keeps the sidebar context through interface font changes", async ({ page }) => {
    await gotoAppShell(page);
    await openSettings(page);
    await openSettingsSection(page, "appearance");
    await scrollSettingsSidebarToEnd(page);
    const offset = await changeSettingsInterfaceFontSizeKeepingSidebarPosition(page, 20);
    await openSettingsHostSection(page, getServerId(), "providers");
    await expectSettingsSidebarScrollOffset(page, offset);
  });

  test("keeps sidebar and detail scrolling independent through section changes", async ({
    page,
  }) => {
    await gotoAppShell(page);
    await openSettings(page);

    await test.step("scrolls the sidebar and detail pane independently", async () => {
      const sidebarOffset = await scrollSettingsSidebarToEnd(page);
      await openSettingsHostSection(page, getServerId(), "providers");
      await expect(page.getByTestId("host-page-providers-card")).toBeVisible();
      const detailOffset = await scrollSettingsDetailDown(page);
      await expectSettingsSidebarScrollOffset(page, sidebarOffset);

      await scrollSettingsSidebarUp(page, 60);
      await expectSettingsSidebarScrollOffset(page, sidebarOffset - 60);
      await expectSettingsDetailScrollOffset(page, detailOffset);
    });

    await test.step("keeps the sidebar position after rapid consecutive selections", async () => {
      const scrollTop = await scrollSettingsSidebarToEnd(page);

      await selectSettingsHostSectionsRapidly(page);
      await expectSettingsSidebarScrollOffset(page, scrollTop);

      await expectSettingsSidebarScrollSettled(page, scrollTop);
    });

    await test.step("keeps the sidebar position when switching between app and host sections", async () => {
      const hostScrollTop = await scrollSettingsSidebarToEnd(page);
      await expect(page.getByTestId("settings-host-section-providers")).toBeInViewport();

      for (const section of [
        "providers",
        "terminals",
        "providers",
        "terminals",
        "providers",
      ] as const) {
        await openSettingsHostSection(page, getServerId(), section);
        await expect(page.getByTestId("page-title")).toHaveText(
          section === "providers" ? "Providers" : "Terminals",
        );
        await expectSettingsSidebarScrollOffset(page, hostScrollTop);
      }

      const sidebar = page.getByTestId("settings-sidebar");
      const appScrollTop = await revealSettingsSidebarSection(page, "about");
      await expect(sidebar.getByRole("button", { name: "About", exact: true })).toBeInViewport();

      await openSettingsSection(page, "about");
      await expectAboutContent(page);
      await expectDiagnosticsContent(page);
      await expectSettingsSidebarScrollOffset(page, appScrollTop);

      // Playwright scrolls a clipped button into view before clicking it, which would move the
      // offset this step checks. Scroll up first so Shortcuts is fully visible.
      await scrollSettingsSidebarUp(page, 60);
      await expectSettingsSidebarScrollOffset(page, appScrollTop - 60);
      await openSettingsSection(page, "shortcuts");
      await expectSettingsSidebarScrollOffset(page, appScrollTop - 60);
    });
  });
});

test.describe("Settings sidebar navigation", () => {
  test("the sidebar host row opens Daemon in one click", async ({ page, withWorkspace }) => {
    const workspace = await withWorkspace({ prefix: "sidebar-host-settings-" });
    await openWorkspace(page, workspace);
    await openSidebarHostPicker(page);
    await sidebarHostRowButton(page).click();

    await expectAppRoute(page, buildSettingsHostSectionRoute(getServerId(), "daemon"));
  });

  test("Enter opens the active sidebar host row", async ({ page, withWorkspace }) => {
    await bindCommandCenterToEnter(page);
    const workspace = await withWorkspace({ prefix: "keyboard-host-settings-" });
    await openWorkspace(page, workspace);
    await openSidebarHostPicker(page);
    await activateSidebarHostSettingsWithKeyboard(page);

    await expectAppRoute(page, buildSettingsHostSectionRoute(getServerId(), "daemon"));
  });

  test("opening Settings closes the composer model selector until it is opened again", async ({
    page,
    withWorkspace,
  }, testInfo) => {
    const workspace = await withWorkspace({ prefix: "settings-model-selector-" });
    await gotoWorkspace(page, workspace.workspaceId);
    await clickNewChat(page);

    const selector = page.getByTestId("combined-model-selector").filter({ visible: true });
    const popover = page.getByTestId("combobox-desktop-container");
    await selector.click();
    await expect(popover).toBeVisible();

    const modifier = process.platform === "darwin" ? "Meta" : "Control";
    await page.keyboard.press(`${modifier}+,`);
    await expect(page).toHaveURL(/\/settings\/general$/);
    await page.screenshot({ path: testInfo.outputPath("settings-after-model-selector.png") });
    await expect(popover).toHaveCount(0);

    await clickSettingsBackToWorkspace(page);
    await expect(selector).toBeVisible();
    await expect(popover).toHaveCount(0);

    await selector.click();
    await expect(popover).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(popover).toHaveCount(0);
  });

  test("opening Settings closes an existing chat's model selector until it is opened again", async ({
    page,
  }, testInfo) => {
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

      const modifier = process.platform === "darwin" ? "Meta" : "Control";
      await page.keyboard.press(`${modifier}+,`);
      await expect(page).toHaveURL(/\/settings\/general$/);
      await page.screenshot({
        path: testInfo.outputPath("settings-after-existing-model-selector.png"),
      });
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

  test("clicking a sidebar section updates the URL and renders the section", async ({ page }) => {
    await gotoAppShell(page);
    await openSettings(page);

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

  test("host choice survives app sections and host screen replacements", async ({ page }) => {
    const primaryServerId = getServerId();
    const secondaryServerId = "srv_e2e_settings_secondary";
    const endpoint = `127.0.0.1:${getE2EDaemonPort()}`;
    await seedSavedSettingsHosts(page, [
      { serverId: primaryServerId, label: "First horse", endpoint },
      { serverId: secondaryServerId, label: "Stable horse", endpoint },
    ]);
    await gotoAppShell(page);
    await openSettings(page);
    await selectSettingsHost(page, secondaryServerId);
    await openSettingsHostSection(page, secondaryServerId, "daemon");
    await openSettingsSection(page, "appearance");
    await expectSettingsHostPickerLabel(page, "Stable horse");
    await openSettingsSection(page, "general");
    await expectSettingsHostPickerLabel(page, "Stable horse");
    await openSettingsHostSection(page, secondaryServerId, "daemon");
    await selectSettingsHost(page, primaryServerId);
    await openSettingsSection(page, "about");
    await expectSettingsHostPickerLabel(page, "First horse");
  });

  test("/h/[serverId]/settings redirects to the host daemon section", async ({ page }) => {
    await gotoAppShell(page);
    await verifyLegacyHostSettingsRedirect(page);
  });

  test("direct connection converts between Form and URI modes", async ({ page }) => {
    await gotoAppShell(page);
    await openSettings(page);
    await openAddHostFlow(page);
    await expectAddHostMethodOptions(page);
    await selectHostConnectionType(page, "direct");
    await expectDirectConnectionMode(page, "Form");

    await test.step("Form fields become a URI", async () => {
      await fillDirectHostAddress(page, "example.paseo.test", "7443");
      await toggleDirectHostSsl(page);
      await selectDirectConnectionMode(page, "URI");
      await expectDirectHostUriValue(page, "tcp://example.paseo.test:7443?ssl=true");
    });

    await test.step("a URI becomes Form fields", async () => {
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
    });

    await test.step("a pairing link pasted into Host stays a URI", async () => {
      const link = "relay://relay.paseo.test:443/srv_e2e_pairing?key=daemon-key&ssl=true";
      await pasteIntoDirectHost(page, link);
      await expectDirectConnectionMode(page, "URI");
      await expectDirectHostUriValue(page, link);
      await expectDirectFormModeDisabled(page);
    });
  });

  test("direct connection form smart-fills on paste without disrupting manual typing", async ({
    page,
  }) => {
    await gotoAppShell(page);
    await openSettings(page);
    await openAddHostFlow(page);
    await selectHostConnectionType(page, "direct");
    await expectDirectConnectionMode(page, "Form");

    await test.step("pasting localhost:port splits Host and Port", async () => {
      await pasteClipboardIntoDirectField(page, "Host", "localhost:6768");
      await expectDirectHostFormValues(page, { host: "localhost", port: "6768", password: "" });
      await expectDirectHostSslDisabled(page);
    });

    await test.step("pasting an https URI populates Host, Port, and Use SSL", async () => {
      await pasteClipboardIntoDirectField(page, "Host", "https://myhost.ts.net:7443/");
      await expectDirectHostFormValues(page, { host: "myhost.ts.net", port: "7443", password: "" });
      await expectDirectHostSslEnabled(page);
    });

    await test.step("pasting a full Paseo URI populates Host, Port, Use SSL, and Password", async () => {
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
    });

    await test.step("pasting https without a port defaults Port to 443", async () => {
      await pasteClipboardIntoDirectField(page, "Host", "https://tunnel.example.test");
      await expectDirectHostFormValues(page, {
        host: "tunnel.example.test",
        port: "443",
        password: "my secret",
      });
      await expectDirectHostSslEnabled(page);
    });

    await test.step("typing bare IPv6 and pasting into the middle of Host stay literal", async () => {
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
    });

    await test.step("pasting a tcp URI without password clears a previous host password", async () => {
      await pasteClipboardIntoDirectField(page, "Host", "tcp://second.example.test:7443");
      await expectDirectHostFormValues(page, {
        host: "second.example.test",
        port: "7443",
        password: "",
      });
      await expectDirectHostSslDisabled(page);
    });

    await test.step("clicking Use SSL after typing an https URL keeps SSL enabled", async () => {
      await expectDirectHostSslDisabled(page);
      await typeDirectHostCharacters(page, "https://typed.example.test:7443");
      await toggleDirectHostSsl(page);
      await expectDirectHostFormValues(page, {
        host: "typed.example.test",
        port: "7443",
        password: "",
      });
      await expectDirectHostSslEnabled(page);
    });

    await test.step("pasting a host:port into Port fills Host and Port", async () => {
      await pasteClipboardIntoDirectField(page, "Port", "hetzner.tail8a2f.ts.net:6768");
      await expectDirectHostFormValues(page, {
        host: "hetzner.tail8a2f.ts.net",
        port: "6768",
        password: "",
      });
    });

    await test.step("pasting a live daemon address connects cleanly", async () => {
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

  test("direct connection connects to a URI with Host blank", async ({ page }) => {
    await gotoAppShell(page);
    await openSettings(page);
    await openAddHostFlow(page);
    await selectHostConnectionType(page, "direct");

    await selectDirectConnectionMode(page, "URI");
    await fillDirectHostUri(page, `tcp://127.0.0.1:${getE2EDaemonPort()}`);

    await connectDirectHost(page);
  });

  test("direct connection connects to an edited URI instead of the form", async ({ page }) => {
    await gotoAppShell(page);
    await openSettings(page);
    await openAddHostFlow(page);
    await selectHostConnectionType(page, "direct");

    await fillDirectHostAddress(page, "127.0.0.1", "9");
    await selectDirectConnectionMode(page, "URI");
    await expectDirectHostUriValue(page, "tcp://127.0.0.1:9");
    await fillDirectHostUri(page, `tcp://127.0.0.1:${getE2EDaemonPort()}`);

    await connectDirectHost(page);
  });

  test("direct connection sends the password in a URI and asks again when it is wrong", async ({
    page,
  }) => {
    const password = "e2e uri password";
    const daemon = await startIsolatedHostDaemon("srv_e2e_uri_password_host", {
      environment: { ...process.env, PASEO_PASSWORD: password },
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

  test("Escape lets settings dropdowns and modals close before leaving settings", async ({
    page,
  }) => {
    await gotoAppShell(page);
    await openSettings(page);

    await test.step("a dropdown owns Escape", async () => {
      await openSettingsSection(page, "appearance");
      await page.getByLabel(/Highlight theme:/).click();
      await expect(page.getByRole("menuitem", { name: "GitHub", exact: true })).toBeVisible();

      await page.keyboard.press("Escape");

      await expect(page.getByRole("menuitem", { name: "GitHub", exact: true })).toHaveCount(0);
      await expect(page).toHaveURL(/\/settings(\/|$)/);
    });

    await test.step("a modal owns Escape", async () => {
      await openAddHostFlow(page);
      await expect(page.getByText("Add connection", { exact: true })).toBeVisible();

      await page.keyboard.press("Escape");

      await expect(page.getByText("Add connection", { exact: true })).toHaveCount(0);
      await expect(page).toHaveURL(/\/settings(\/|$)/);
    });

    await page.keyboard.press("Escape");
    await expect(page).not.toHaveURL(/\/settings(\/|$)/);
  });
});

test.describe("Settings — compact master-detail", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("preserves Settings and sidebar continuity across open, close, capsule Settings, workspace taps, and browser Back", async ({
    page,
    withWorkspace,
  }, testInfo) => {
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

    const openingFrames = await captureCompactSidebarReturn(page, () =>
      openSettingsFromCompactSidebar(page),
    );
    await writeFile(
      testInfo.outputPath("sidebar-opening-frames.json"),
      JSON.stringify(openingFrames, null, 2),
    );
    expect(openingFrames.some((frame) => frame.settingsVisible)).toBe(true);
    expect(openingFrames.every((frame) => frame.sidebarVisible || frame.settingsVisible)).toBe(
      true,
    );
    await expect(originRow).toHaveAttribute("aria-selected", "true");

    // Drill into a detail screen, return to Settings root, then open the sidebar over Settings.
    await openSettingsSection(page, "appearance");
    await expect(originRow).toHaveAttribute("aria-selected", "true");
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
    await expect(workspaceRow).toHaveAttribute("aria-selected", "true");

    await openSettingsSection(page, "appearance");
    await expect(workspaceRow).toHaveAttribute("aria-selected", "true");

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

  test("opens compact app and host details and returns through the settings list", async ({
    page,
    withWorkspace,
  }) => {
    const workspace = await withWorkspace({ prefix: "settings-open-project-return-" });
    await gotoAppShell(page);
    await openCompactSettings(page, buildNewWorkspaceRoute({ serverId: getServerId() }));

    await expectSettingsSidebarSections(page, ["general", "hosts", "about"]);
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

    await test.step("open host details and return through the list", async () => {
      await openCompactSettingsHost(page);
      await expectSettingsBackButton(page);
      await expectSettingsSidebarHidden(page);
      await goBackInSettings(page);
      await expectAppRoute(page, buildSettingsRoute());
      await expectSettingsSidebarVisible(page);
      await expectSettingsBackButton(page);
      await openCompactSidebarOverSettings(page);
      await closeCompactSidebarToSettings(page);
      await openCompactSidebarOverSettings(page);
      await openCompactWorkspaceFromSidebar(page, workspace);
    });
  });

  test("host picker settings opens Daemon and backs through the settings list", async ({
    page,
    withWorkspace,
  }) => {
    const workspace = await withWorkspace({ prefix: "host-picker-settings-back-" });

    await openWorkspace(page, workspace);
    await page.getByRole("button", { name: "Open menu", exact: true }).click();
    await openPhoneHostsPicker(page);
    await sidebarHostRowButton(page).click();

    await expectAppRoute(page, buildSettingsHostSectionRoute(getServerId(), "daemon"));
    await expect(page.getByText("Daemon", { exact: true }).first()).toBeVisible();

    await goBackInSettings(page);
    await expectCompactSettingsList(page);

    await openCompactSidebarOverSettings(page);

    await test.step("the picker's cog opens Hosts and backs through the same way", async () => {
      await openPhoneHostsPicker(page);
      await manageHostsButton(page).click();
      await expectHostsSettingsOpen(page);

      await goBackInSettings(page);
      await expectCompactSettingsList(page);

      await openCompactSidebarOverSettings(page);
      await openCompactWorkspaceFromSidebar(page, workspace);
    });
  });

  test("switching the host picker on the settings list scopes host rows without navigating", async ({
    page,
  }) => {
    const primaryServerId = getServerId();
    const secondaryServerId = "srv_e2e_settings_secondary";
    const secondaryHostLabel = "Stable horse";
    const endpoint = `127.0.0.1:${getE2EDaemonPort()}`;

    await seedSavedSettingsHosts(page, [
      { serverId: primaryServerId, label: "First horse", endpoint },
      { serverId: secondaryServerId, label: secondaryHostLabel, endpoint },
    ]);
    await gotoAppShell(page);
    await openCompactSettings(page, buildNewWorkspaceRoute({ serverId: primaryServerId }));

    await selectSettingsHost(page, secondaryServerId);

    await expectAppRoute(page, buildSettingsRoute());
    await expectSettingsSidebarVisible(page);
    await expectSettingsHostPickerLabel(page, secondaryHostLabel);

    await openSettingsHostSection(page, secondaryServerId, "daemon");
    await goBackInSettings(page);
    await expectSettingsHostPickerLabel(page, secondaryHostLabel);

    await openSettingsSection(page, "appearance");
    await goBackInSettings(page);
    await expectSettingsHostPickerLabel(page, secondaryHostLabel);
    await openSettingsHostSection(page, secondaryServerId, "daemon");
    await goBackInSettings(page);
    await expectSettingsHostPickerLabel(page, secondaryHostLabel);
  });

  test("removing the last active host returns to welcome after settings closes", async ({
    page,
    withWorkspace,
  }) => {
    const workspace = await withWorkspace({ prefix: "remove-host-compact-" });

    await openWorkspace(page, workspace);
    await openCompactSettings(page, buildHostWorkspaceRoute(getServerId(), workspace.workspaceId));
    await openClientHostSettings(page, getServerId());
    await removeCurrentHostFromSettings(page);
    await goBackInSettings(page);
    await closeCompactSettings(page);

    await expect(page).toHaveURL(/\/welcome$/);
    await expect(page.getByTestId("welcome-direct-connection")).toBeVisible();
  });
});

async function measureDockedNavigation(page: import("@playwright/test").Page, width: number) {
  await page.setViewportSize({ width, height: 951 });
  const schedules = page.getByRole("button", { name: /^Schedules/ }).filter({ visible: true });
  const settings = page
    .getByRole("button", { name: "Settings", exact: true })
    .filter({ visible: true });
  await expect(schedules).toBeVisible();
  await expect(settings).toBeVisible();
  return {
    width,
    schedules: await schedules.evaluate((el) => el.getBoundingClientRect().height),
    settings: await settings.evaluate((el) => el.getBoundingClientRect().height),
  };
}

async function measureSettingsSplit(page: import("@playwright/test").Page, width: number) {
  await page.setViewportSize({ width, height: 951 });
  const sidebar = page.getByTestId("settings-sidebar");
  const detail = page.getByTestId("settings-detail-pane");
  await expect(sidebar).toBeVisible();
  await expect(detail).toBeVisible();
  return {
    width,
    sidebar: await sidebar.evaluate((el) => el.getBoundingClientRect().width),
    detail: await detail.evaluate((el) => el.getBoundingClientRect().width),
  };
}

async function expectConsistentDockedNavigation(page: import("@playwright/test").Page) {
  const wide = await measureDockedNavigation(page, 951);
  for (const width of [600, 669, 719, 720]) {
    const narrow = await measureDockedNavigation(page, width);
    expect
      .soft(narrow.schedules, `Schedules keeps its wide-layout density at ${width}`)
      .toBeCloseTo(wide.schedules, 0);
    expect
      .soft(narrow.settings, `Settings keeps its wide-layout density at ${width}`)
      .toBeCloseTo(wide.settings, 0);
  }
}

async function expectSettingsDetailKeepsReadingWidth(page: import("@playwright/test").Page) {
  const reference = await measureSettingsSplit(page, 720);
  for (const width of [600, 669, 719]) {
    const narrow = await measureSettingsSplit(page, width);
    expect
      .soft(narrow.detail, `Settings preserves its detail budget at ${width}`)
      .toBeGreaterThanOrEqual(reference.detail);
    expect
      .soft(narrow.sidebar, `Settings navigation yields width at ${width}`)
      .toBeLessThan(reference.sidebar);
  }
  const wide = await measureSettingsSplit(page, 951);
  expect(wide.sidebar).toBeCloseTo(reference.sidebar, 0);
  expect(wide.detail).toBeGreaterThan(reference.detail);
}

test("docked navigation keeps its density and Settings preserves reading width", async ({
  page,
  withWorkspace,
}) => {
  const workspace = await withWorkspace({ prefix: "narrow-wide-layout-" });
  await gotoWorkspace(page, workspace.workspaceId);
  await expectConsistentDockedNavigation(page);
  await openSettings(page);
  await openSettingsSection(page, "appearance");
  await expectAppearanceContent(page);
  await expectSettingsDetailKeepsReadingWidth(page);
  await page.setViewportSize({ width: 599, height: 951 });
  await expectSettingsSidebarHidden(page);
  await expectAppearanceContent(page);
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
