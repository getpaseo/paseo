import { expect, test as base } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import {
  addConnectedHostAndReload,
  chooseHostBadgeDisplay,
  chooseHostColor,
  chooseHostIcon,
  expectHostAppearancePreview,
  expectHostBadgeIconOnly,
  expectHostBadgeName,
  expectHostBadgeTinted,
  expectHostGlyph,
  expectHostSelectorStatusIcon,
  expectHostsSettingsOpen,
  expectNoHostBadge,
  leaveHostAppearanceSettings,
  manageHostsButton,
  openHostAppearanceSettings,
  reloadPreservingHostRegistry,
  renameHostFromSettings,
  waitForConnectedHost,
} from "../support/helpers/hosts";
import {
  clickSettingsBackToWorkspace,
  openProviderDetail,
  openSettingsHostSection,
  settingsHost,
} from "../support/helpers/settings";
import { PHONE_WINDOW, SPLIT_WINDOW } from "../support/helpers/settings-list-and-item";
import {
  type IsolatedHostDaemon,
  startIsolatedHostDaemon,
} from "../support/helpers/isolated-host-daemon";
import { seedWorkspace, type SeededWorkspace } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import { waitForSidebarHydration } from "../support/helpers/workspace-ui";

const PRIMARY_HOST_LABEL = "Primary Host";
const SECONDARY_HOST_LABEL = "Secondary Host";

interface TwoHostSidebar {
  primaryServerId: string;
  primaryWorkspaceId: string;
  secondaryServerId: string;
  secondaryWorkspaceId: string;
}

// The host badge only appears once the visible sidebar spans more than one host, and that count
// runs over visible projects — so an offline host with no workspaces will not raise it. Two real
// daemons, each with a seeded workspace, is the minimum shape that exercises the feature.
const test = base.extend<{ twoHostSidebar: TwoHostSidebar }>({
  twoHostSidebar: async ({ page }, provide) => {
    const secondaryHost: IsolatedHostDaemon = await startIsolatedHostDaemon(
      "host-appearance-secondary",
    );
    let primary: SeededWorkspace | null = null;
    let secondary: SeededWorkspace | null = null;

    try {
      primary = await seedWorkspace({
        repoPrefix: "host-appearance-primary-",
        title: "Primary workspace",
      });
      secondary = await seedWorkspace({
        repoPrefix: "host-appearance-secondary-",
        title: "Secondary workspace",
        port: secondaryHost.port,
      });

      await gotoAppShell(page);
      await addConnectedHostAndReload(page, {
        serverId: secondaryHost.serverId,
        label: SECONDARY_HOST_LABEL,
        port: secondaryHost.port,
        primaryLabel: PRIMARY_HOST_LABEL,
      });
      await waitForConnectedHost(page, {
        serverId: secondaryHost.serverId,
        endpoint: `localhost:${secondaryHost.port}`,
      });
      await waitForSidebarHydration(page);

      await provide({
        primaryServerId: getServerId(),
        primaryWorkspaceId: primary.workspaceId,
        secondaryServerId: secondaryHost.serverId,
        secondaryWorkspaceId: secondary.workspaceId,
      });
    } finally {
      await primary?.cleanup().catch(() => undefined);
      await secondary?.cleanup().catch(() => undefined);
      await secondaryHost.close().catch(() => undefined);
    }
  },
});

test.describe.configure({ timeout: 180_000 });

test("customizes a host badge and preserves its appearance after reload", async ({
  page,
  twoHostSidebar,
}) => {
  const badge = {
    serverId: twoHostSidebar.secondaryServerId,
    workspaceId: twoHostSidebar.secondaryWorkspaceId,
  };
  const hostName = "Developer MacBook Pro.local";

  await test.step("rename the host and use its available sidebar width", async () => {
    await expectHostBadgeName(page, { ...badge, hostName: SECONDARY_HOST_LABEL });
    await openHostAppearanceSettings(page, badge.serverId);
    await renameHostFromSettings(page, hostName);
    await leaveHostAppearanceSettings(page);
    await expectHostBadgeName(page, { ...badge, hostName });

    const row = page.getByTestId(`sidebar-workspace-row-${badge.serverId}:${badge.workspaceId}`);
    const hostBadge = row.getByTestId(`host-badge-${badge.serverId}`);
    const [badgeBox, rowBox] = await Promise.all([hostBadge.boundingBox(), row.boundingBox()]);
    expect(badgeBox).not.toBeNull();
    expect(rowBox).not.toBeNull();
    expect(badgeBox!.width).toBeGreaterThan(96);
    expect(badgeBox!.x + badgeBox!.width).toBeLessThanOrEqual(rowBox!.x + rowBox!.width);
    const widths = await hostBadge.getByText(hostName, { exact: true }).evaluate((label) => ({
      client: label.clientWidth,
      content: label.scrollWidth,
    }));
    expect(widths.content).toBeLessThanOrEqual(widths.client);
  });

  await test.step("preview a color and icon and apply them to the sidebar badge, host selectors, and host popover", async () => {
    await openHostAppearanceSettings(page, badge.serverId);
    await chooseHostColor(page, "Teal");
    await chooseHostIcon(page, "Laptop");
    await expectHostAppearancePreview(page, { serverId: badge.serverId, hostName, color: "teal" });

    // The host's bar in Settings shows its resolved icon badged with its status dot.
    const hostBar = settingsHost(page, badge.serverId).locator("..");
    await expectHostSelectorStatusIcon(hostBar, { color: "teal" });

    await leaveHostAppearanceSettings(page);
    await expectHostBadgeTinted(page, { ...badge, hostName, color: "teal" });

    // The New Workspace host selector also shows the host icon with its status dot.
    await page.getByTestId("sidebar-global-new-workspace").click();
    const newWorkspaceHostTrigger = page.getByTestId("host-picker-trigger");
    await expect(newWorkspaceHostTrigger).toBeVisible();
    await newWorkspaceHostTrigger.click();
    await page.getByTestId(`new-workspace-host-picker-option-${badge.serverId}`).click();
    await expectHostSelectorStatusIcon(newWorkspaceHostTrigger, { color: "teal" });

    await page.getByTestId("sidebar-hosts-trigger").click();
    const hostRow = page.getByTestId(`sidebar-host-row-${badge.serverId}`);
    await expect(hostRow).toBeVisible();
    await expect(hostRow).toContainText("Direct");
    await expect(hostRow).toContainText(/\d+(?:\.\d+)?(?:µs|ms|s)/);
    await expect(hostRow).not.toContainText(/agents?/i);
    await page.keyboard.press("Escape");
  });

  await test.step("lead the host's name on its settings titles with that icon", async () => {
    await openHostAppearanceSettings(page, badge.serverId);
    await expectHostGlyph(page, "page title", "teal");
    await chooseHostColor(page, "Pink");
    await expectHostGlyph(page, "page title", "pink");

    await page.setViewportSize(SPLIT_WINDOW);
    await openSettingsHostSection(page, badge.serverId, "providers");
    await openProviderDetail(page, "Claude");
    // Beside the open provider, the list's title is the strip.
    await expectHostGlyph(page, "page title", "pink");

    await page.setViewportSize(PHONE_WINDOW);
    await expectHostGlyph(page, "phone subtitle", "pink");
    await page.getByRole("button", { name: "Back", exact: true }).filter({ visible: true }).click();
    await page.getByRole("button", { name: "Back", exact: true }).filter({ visible: true }).click();
    await expect(page.getByTestId("settings-host-pages")).toBeVisible();
    await expectHostGlyph(page, "phone title", "pink");

    await page.setViewportSize(SPLIT_WINDOW);
    await leaveHostAppearanceSettings(page);
  });

  await test.step("keep the icon-only preference through reload", async () => {
    await openHostAppearanceSettings(page, badge.serverId);
    await chooseHostBadgeDisplay(page, "Icon only");
    await leaveHostAppearanceSettings(page);
    await expectHostBadgeIconOnly(page, { ...badge, hostName });
    await reloadPreservingHostRegistry(page);
    await waitForSidebarHydration(page);
    await expectHostBadgeIconOnly(page, { ...badge, hostName });
  });

  await test.step("hide this badge without hiding the other host", async () => {
    await openHostAppearanceSettings(page, badge.serverId);
    await chooseHostBadgeDisplay(page, "Hidden");
    await leaveHostAppearanceSettings(page);
    await expectNoHostBadge(page, { ...badge, hostName });
    await expectHostBadgeName(page, {
      serverId: twoHostSidebar.primaryServerId,
      workspaceId: twoHostSidebar.primaryWorkspaceId,
      hostName: PRIMARY_HOST_LABEL,
    });
  });
});

base(
  "the sidebar host picker adds a host or opens the Hosts settings, by keyboard and click",
  async ({ page }) => {
    await gotoAppShell(page);
    const trigger = page.getByTestId("sidebar-hosts-trigger");
    await expect(trigger).toBeVisible();

    // ArrowDown + Enter on Add host must open the Add connection dialog rather than selecting the active host.
    const addConnectionDialog = page.getByRole("dialog").filter({ hasText: "Add connection" });
    await trigger.click();
    const listbox = page.getByTestId("combobox-desktop-container");
    const addHostOption = page.getByRole("option", { name: "Add host", exact: true });
    await expect(addHostOption).toBeVisible();
    await expect(addHostOption).toHaveAttribute("tabindex", "-1");
    await page.keyboard.press("ArrowDown");
    await expect(listbox).toHaveAttribute(
      "aria-activedescendant",
      (await addHostOption.getAttribute("id"))!,
    );
    await page.keyboard.press("Enter");
    await expect(addConnectionDialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(addConnectionDialog).toBeHidden();

    // Clicking the Add host option also opens Add connection.
    await trigger.click();
    await expect(addHostOption).toBeVisible();
    await addHostOption.click();
    await expect(addConnectionDialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(addConnectionDialog).toBeHidden();

    await base.step("the list keeps focus on open, and Tab moves to the cog and back", async () => {
      await trigger.click();
      await expect(manageHostsButton(page)).toBeVisible();
      await expect(listbox).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(manageHostsButton(page)).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(listbox).toBeFocused();
      await page.keyboard.press("Shift+Tab");
      await expect(manageHostsButton(page)).toBeFocused();
    });

    await base.step(
      "Enter on the cog opens the host settings, not the highlighted option",
      async () => {
        await page.keyboard.press("Enter");
        await expectHostsSettingsOpen(page, getServerId());
        await expect(addConnectionDialog).toHaveCount(0);
      },
    );

    await base.step("clicking the cog opens the host settings", async () => {
      await clickSettingsBackToWorkspace(page);
      await trigger.click();
      await manageHostsButton(page).click();
      await expectHostsSettingsOpen(page, getServerId());
      await expect(addConnectionDialog).toHaveCount(0);
    });
  },
);
