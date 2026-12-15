import { expect, test } from "../../app/e2e/support/fixtures";
import { gotoAppShell, openSettings } from "../../app/e2e/support/helpers/app";
import { seedWorkspace } from "../../app/e2e/support/helpers/seed-client";
import { getServerId } from "../../app/e2e/support/helpers/server-id";
import {
  openHostSection,
  openSettingsHost,
  seedSavedSettingsHosts,
} from "../../app/e2e/support/helpers/settings";
import {
  loadRealDaemonState,
  installDesktopRuntime,
  openDesktopAboutSettings,
  openDesktopSettings,
  expectUpdateBanner,
  clickCheckForUpdates,
  expectPendingUpdateCheckResult,
  expectReadyUpdateCheckResult,
  clickInstallUpdate,
  expectInstallInProgress,
  interceptDaemonManagementConfirmDialog,
  interceptDaemonStopConfirmDialog,
  toggleDaemonManagement,
  expectDaemonManagementConfirmDialog,
  expectDaemonManagementEnabled,
  expectDaemonManagementDisabled,
  expectDaemonStatusPid,
  expectDaemonStatusLogPath,
  expectDaemonStatusVersion,
} from "./support/runtime";

// These renderer cases use the Desktop bridge fixture. Actual Electron ownership
// and native confirmation journeys live in daemon-lifecycle.e2e.mjs.
test.describe("Desktop updates", () => {
  test("a desktop-managed daemon explains why its update action is disabled", async ({
    page,
    desktopManagedOutdatedDaemon,
  }) => {
    await seedSavedSettingsHosts(page, [desktopManagedOutdatedDaemon]);
    await page.reload();
    await openSettings(page);
    await openSettingsHost(page, desktopManagedOutdatedDaemon.serverId);
    await openHostSection(page, desktopManagedOutdatedDaemon.serverId, "daemon");

    const updateCard = page.getByTestId("host-page-update-card");
    await expect(updateCard).toBeVisible();
    await expect(updateCard).toContainText(
      "This daemon is managed by Paseo Desktop. Update Paseo Desktop on the host.",
    );
    await expect(page.getByTestId("host-page-update-button")).toBeDisabled();
  });

  test("clicking install shows the installing state on the callout", async ({ page }) => {
    await installDesktopRuntime(page, {
      serverId: getServerId(),
      updateAvailable: true,
      latestVersion: "1.2.3",
      slowInstall: true,
    });
    await gotoAppShell(page);

    await expectUpdateBanner(page, "1.2.3");
    await clickInstallUpdate(page);
    await expectInstallInProgress(page);
  });

  test("manual check reports a found update while it downloads", async ({ page }) => {
    await installDesktopRuntime(page, {
      serverId: getServerId(),
      updateAvailable: true,
      latestVersion: "1.2.3",
      updateReadyToInstall: false,
    });
    await gotoAppShell(page);
    await openDesktopAboutSettings(page);

    await clickCheckForUpdates(page);

    await expectPendingUpdateCheckResult(page, "1.2.3");
  });

  test("manual update remains available after the automatic rollout recheck", async ({ page }) => {
    await installDesktopRuntime(page, {
      serverId: getServerId(),
      latestVersion: "1.2.3",
      manualUpdateBypassesRollout: true,
    });
    await gotoAppShell(page);
    await openDesktopAboutSettings(page);

    await clickCheckForUpdates(page);
    await expectPendingUpdateCheckResult(page, "1.2.3");
    await expectReadyUpdateCheckResult(page, "1.2.3");
  });

  test("off mode skips automatic update checks until Check is clicked", async ({ page }) => {
    await installDesktopRuntime(page, {
      serverId: getServerId(),
      updateMode: "off",
      updateAvailable: true,
      latestVersion: "1.2.3",
    });
    await gotoAppShell(page);
    await openDesktopAboutSettings(page);

    await expect(
      page.getByText("Never check automatically. Only check when you click Check"),
    ).toBeVisible();
    await expect(page.getByTestId("update-callout")).toHaveCount(0);
    const automaticChecks = await page.evaluate(() => window.__capturedUpdateChecks ?? []);
    expect(automaticChecks).toEqual([]);

    await clickCheckForUpdates(page);
    await expect(page.getByText(/Update available: v1\.2\.3/)).toBeVisible();
    await expect(page.getByRole("button", { name: "Download v1.2.3" })).toBeEnabled();
  });

  test("notify mode shows Download and live download progress", async ({ page }) => {
    await installDesktopRuntime(page, {
      serverId: getServerId(),
      updateMode: "notify",
      updateAvailable: true,
      latestVersion: "1.2.3",
      downloadProgressSteps: [42, 78],
      slowInstall: true,
    });
    await gotoAppShell(page);

    const callout = page.getByTestId("update-callout");
    await expect(callout).toBeVisible({ timeout: 15_000 });
    await expect(callout).toContainText("v1.2.3 is available to download.");
    await page.getByRole("button", { name: "Download", exact: true }).click();
    await expect(callout).toContainText("Downloading v1.2.3... 42%");
    await expect(callout.getByRole("progressbar")).toBeVisible();
  });

  test("starting download in About updates the sidebar callout and disables its action", async ({
    page,
  }) => {
    await installDesktopRuntime(page, {
      serverId: getServerId(),
      updateMode: "notify",
      updateAvailable: true,
      latestVersion: "1.2.3",
      downloadProgressSteps: [55],
      slowInstall: true,
      confirmShouldAccept: true,
    });
    await gotoAppShell(page);
    await expect(page.getByTestId("update-callout")).toBeVisible({ timeout: 15_000 });

    await openDesktopAboutSettings(page);
    await page.getByRole("button", { name: "Download v1.2.3" }).click();
    await expect(
      page.getByTestId("settings-detail-scroll-body").getByText("Downloading v1.2.3... 55%"),
    ).toBeVisible();

    await page.getByRole("button", { name: "Back" }).click();
    const callout = page.getByTestId("update-callout");
    await expect(callout).toContainText("Downloading v1.2.3... 55%");
    await expect(callout.getByRole("button", { name: "Downloading..." })).toBeDisabled();
  });

  test("Update when idle waits for running local agents, shows sidebar status, and installs after settle", async ({
    page,
  }) => {
    const serverId = getServerId();
    const workspace = await seedWorkspace({ repoPrefix: "update-when-idle" });
    try {
      const agent = await workspace.client.createAgent({
        provider: "mock",
        cwd: workspace.repoPath,
        workspaceId: workspace.workspaceId,
        title: "Long running turn",
        modeId: "load-test",
        model: "ten-second-stream",
        initialPrompt: "stream until finished",
      });
      await workspace.client.waitForAgentUpsert(
        agent.id,
        (snapshot) => snapshot.status === "running",
      );

      await installDesktopRuntime(page, {
        serverId,
        updateAvailable: true,
        latestVersion: "1.2.3",
        slowInstall: true,
      });
      await gotoAppShell(page);

      const callout = page.getByTestId("update-callout");
      await expect(callout).toBeVisible({ timeout: 15_000 });
      await expect(callout.getByRole("button", { name: "Update when idle" })).toBeVisible();

      await openDesktopAboutSettings(page);
      const scheduleBtn = page.getByTestId("settings-about-update-when-idle");
      await expect(scheduleBtn).toBeVisible();
      await expect(scheduleBtn).toHaveText("Update when idle");

      await scheduleBtn.hover();
      await expect(
        page.getByText("Queue update to happen once all active agents become idle."),
      ).toBeVisible();

      await scheduleBtn.click();
      await expect(scheduleBtn).toHaveText("Cancel scheduled update");
      await expect(
        page.getByText("Waiting for 1 running agent to finish before updating..."),
      ).toBeVisible();

      await page.getByRole("button", { name: "Back" }).click();
      await expect(callout).toBeVisible();
      await expect(callout).toContainText("Update scheduled");
      await expect(callout).toContainText(
        "Waiting for 1 running agent to finish before installing v1.2.3.",
      );
      await expect(callout.getByTestId("update-callout-dismiss")).toHaveCount(0);

      await workspace.client.waitForFinish(agent.id, 30_000);
      await expectInstallInProgress(page);
    } finally {
      await workspace.cleanup();
    }
  });
});

test.describe("Desktop daemon management", () => {
  test("cancelling the management confirmation preserves the enabled daemon", async ({ page }) => {
    const serverId = getServerId();
    await installDesktopRuntime(page, {
      serverId,
      manageBuiltInDaemon: true,
      ownedByDesktop: true,
      confirmShouldAccept: false,
    });
    await gotoAppShell(page);
    await openDesktopSettings(page, serverId);

    const dialogArgs = await interceptDaemonManagementConfirmDialog(page);
    expectDaemonManagementConfirmDialog(dialogArgs);

    await expectDaemonManagementEnabled(page);
  });

  test("confirming the dialog disables built-in daemon management", async ({ page }) => {
    const serverId = getServerId();
    await installDesktopRuntime(page, {
      serverId,
      manageBuiltInDaemon: true,
      ownedByDesktop: true,
      confirmShouldAccept: true,
    });
    await gotoAppShell(page);
    await openDesktopSettings(page, serverId);

    await toggleDaemonManagement(page, "disable");

    await expectDaemonManagementDisabled(page);
  });

  test("daemon status panel renders version, PID, and log path from the real daemon", async ({
    page,
  }) => {
    const serverId = getServerId();
    const realState = await loadRealDaemonState();
    await installDesktopRuntime(page, {
      serverId,
      manageBuiltInDaemon: false,
      daemonPid: realState.pid,
      daemonVersion: realState.version,
      daemonLogPath: realState.logPath,
    });
    await gotoAppShell(page);
    await openDesktopSettings(page, serverId);

    await expectDaemonStatusVersion(page, realState.version);
    await expectDaemonStatusPid(page, realState.pid);
    await expectDaemonStatusLogPath(page, realState.logPath);
  });

  for (const confirmShouldAccept of [false, true]) {
    test(`${confirmShouldAccept ? "confirming" : "cancelling"} Stop identifies the owned daemon`, async ({
      page,
    }) => {
      const serverId = getServerId();
      const realState = await loadRealDaemonState();
      const daemonHome = process.env.E2E_PASEO_HOME!;
      await installDesktopRuntime(page, {
        serverId,
        daemonPid: realState.pid,
        daemonHome,
        ownedByDesktop: true,
        confirmShouldAccept,
      });
      await gotoAppShell(page);
      await openDesktopSettings(page, serverId);

      const dialog = await interceptDaemonStopConfirmDialog(page);
      expect(dialog).toEqual({
        title: "Stop local daemon?",
        message: [
          "This daemon was launched by this Desktop session.",
          `Home: ${daemonHome}`,
          `Supervisor PID: ${realState.pid}`,
          "Running agent work will be interrupted.",
        ].join("\n"),
      });
      await expectDaemonStatusPid(page, confirmShouldAccept ? null : realState.pid);
    });
  }
});
