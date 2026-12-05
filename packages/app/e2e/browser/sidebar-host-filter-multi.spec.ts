import { expect } from "@playwright/test";
import { test } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import {
  addConnectedHostsAndReload,
  addOfflineHostAndReload,
  expectHostFilterRow,
  openSidebarHostFilter,
  selectAllHostsFilter,
  toggleActiveHostsOnly,
  toggleHostFilter,
} from "../support/helpers/hosts";
import { startIsolatedHostDaemon } from "../support/helpers/isolated-host-daemon";
import { waitForWorkspaceInReplicaCache } from "../support/helpers/replica-cache-storage";
import { seedWorkspace } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";

const SECONDARY_HOST_ID = "host-filter-secondary";

test.describe("Sidebar host filter (multi-select)", () => {
  test.describe.configure({ timeout: 120_000 });

  test("pins the sidebar to multiple selected hosts at once", async ({ page }) => {
    const seeded = await seedWorkspace({ repoPrefix: "host-filter-" });
    const serverId = getServerId();
    const workspaceRow = page.getByTestId(
      `sidebar-workspace-row-${serverId}:${seeded.workspaceId}`,
    );

    try {
      // A second (offline) host is enough to surface the host filter without a second daemon.
      await gotoAppShell(page);
      await addOfflineHostAndReload(page, { serverId: SECONDARY_HOST_ID, label: "Secondary Host" });
      await expect(workspaceRow).toBeVisible({ timeout: 30_000 });

      await openSidebarHostFilter(page);
      await expectHostFilterRow(page, serverId);
      await expectHostFilterRow(page, SECONDARY_HOST_ID);

      // Pin the primary host — its workspace stays visible.
      await toggleHostFilter(page, serverId);
      await expect(workspaceRow).toBeVisible();

      // Add the secondary host without clearing the primary. Under single-select this would replace
      // the primary and hide the workspace; multi-select keeps both pinned, so it stays visible.
      await toggleHostFilter(page, SECONDARY_HOST_ID);
      await expect(workspaceRow).toBeVisible();

      // Drop the primary host — only the (empty) secondary host remains pinned, so the workspace hides.
      await toggleHostFilter(page, serverId);
      await expect(workspaceRow).toHaveCount(0, { timeout: 10_000 });

      // Back to all hosts — the workspace returns.
      await selectAllHostsFilter(page);
      await expect(workspaceRow).toBeVisible({ timeout: 10_000 });
    } finally {
      await seeded.cleanup();
    }
  });

  test("hides cached projects from offline hosts when active-only is on", async ({ page }) => {
    test.setTimeout(180_000);
    const secondary = await startIsolatedHostDaemon("host-filter-active-secondary");
    const secondaryWorkspace = await seedWorkspace({
      repoPrefix: "host-filter-active-secondary-",
      port: secondary.port,
    });
    const primary = await seedWorkspace({ repoPrefix: "host-filter-active-primary-" });
    const primaryServerId = getServerId();
    const primaryRow = page.getByTestId(
      `sidebar-workspace-row-${primaryServerId}:${primary.workspaceId}`,
    );
    const secondaryRow = page.getByTestId(
      `sidebar-workspace-row-${secondary.serverId}:${secondaryWorkspace.workspaceId}`,
    );

    try {
      await gotoAppShell(page);
      await addConnectedHostsAndReload(page, [
        { serverId: secondary.serverId, label: "Secondary Host", port: secondary.port },
      ]);
      await expect(primaryRow).toBeVisible({ timeout: 30_000 });
      await expect(secondaryRow).toBeVisible({ timeout: 30_000 });
      await waitForWorkspaceInReplicaCache(page, secondaryWorkspace.workspaceId);

      // Reopen with the secondary host offline so its project only exists in the replica cache.
      await secondary.close();
      await addConnectedHostsAndReload(page, [
        { serverId: secondary.serverId, label: "Secondary Host", port: secondary.port },
      ]);
      await expect(primaryRow).toBeVisible({ timeout: 30_000 });
      await expect(secondaryRow).toBeVisible({ timeout: 30_000 });

      await openSidebarHostFilter(page);
      await toggleActiveHostsOnly(page);

      await expect(secondaryRow).toHaveCount(0, { timeout: 10_000 });
      await expect(primaryRow).toBeVisible();

      await toggleActiveHostsOnly(page);
      await expect(secondaryRow).toBeVisible({ timeout: 10_000 });
    } finally {
      await secondary.close();
      await secondaryWorkspace.cleanup();
      await primary.cleanup();
    }
  });

  test("keeps active-only filtering off by default and remembers it across reloads", async ({
    page,
  }) => {
    const seeded = await seedWorkspace({ repoPrefix: "host-filter-active-" });
    const serverId = getServerId();
    const workspaceRow = page.getByTestId(
      `sidebar-workspace-row-${serverId}:${seeded.workspaceId}`,
    );
    const activeOnly = page.getByTestId("sidebar-host-filter-active-only");

    try {
      await gotoAppShell(page);
      await addOfflineHostAndReload(page, {
        serverId: SECONDARY_HOST_ID,
        label: "Secondary Host",
      });
      await expect(workspaceRow).toBeVisible({ timeout: 30_000 });

      await openSidebarHostFilter(page);
      await expect(activeOnly).toHaveAttribute("aria-checked", "false");

      await toggleActiveHostsOnly(page);
      await expect(activeOnly).toHaveAttribute("aria-checked", "true");
      // The primary host is online, so its project stays in the sidebar.
      await expect(workspaceRow).toBeVisible();

      await page.reload();
      await expect(workspaceRow).toBeVisible({ timeout: 30_000 });

      await openSidebarHostFilter(page);
      await expect(activeOnly).toHaveAttribute("aria-checked", "true");
    } finally {
      await seeded.cleanup();
    }
  });
});
