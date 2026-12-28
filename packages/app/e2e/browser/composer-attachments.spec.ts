import { existsSync } from "node:fs";
import { expect, test } from "../support/fixtures";
import { clickNewChat } from "../support/helpers/launcher";
import {
  expectComposerVisible,
  submitMessage,
  openAttachmentMenu,
} from "../support/helpers/composer";
import { gotoAppShell } from "../support/helpers/app";
import {
  waitForSidebarHydration,
  switchWorkspaceViaSidebar,
} from "../support/helpers/workspace-ui";
import { seedWorkspace } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import {
  observeCrossHostAttachmentTraffic,
  withAttachmentSourceFixture,
} from "../support/helpers/attachment-source";
import { startIsolatedHostDaemon } from "../support/helpers/isolated-host-daemon";
import { connectNewWorkspaceDaemonClient } from "../support/helpers/new-workspace";
import { copyPluginFixture } from "../support/helpers/plugin-fixture";
import { approveClientPluginsInUi } from "../support/helpers/plugin-execution-approval";
import { addConnectedHostAndReload } from "../support/helpers/hosts";

test.describe("Composer attachments", () => {
  test("New Agent offers an attachment source shortcut with a default result", async ({
    page,
  }, info) => {
    await withAttachmentSourceFixture(page, info, async (context) => {
      await context.openShortcut();
      await context.expectPickerLabels("desktop");
      await context.attachDefaultResult("desktop");
      await context.expectAttachmentInDraft();
    });
  });

  test("cross-host attachment asks before searching and retains the source host", async ({
    page,
  }, info) => {
    info.setTimeout(120_000);
    const cleanup: Array<() => Promise<unknown>> = [];
    let journeyFailed = false;
    let journeyError: unknown;
    try {
      const workspace = await seedWorkspace({ repoPrefix: "cross-host-attachment-" });
      cleanup.push(() => workspace.cleanup());
      const sourceHost = await startIsolatedHostDaemon("cross-host-attachment-source");
      cleanup.push(() => sourceHost.close());
      const sourceClient = await connectNewWorkspaceDaemonClient({
        port: sourceHost.port,
        ownProjects: false,
      });
      cleanup.push(() => sourceClient.close());
      const destinationClient = await connectNewWorkspaceDaemonClient({ ownProjects: false });
      cleanup.push(() => destinationClient.close());
      const plugin = await copyPluginFixture("attachment-source");
      cleanup.push(() => plugin.cleanup());
      const traffic = await observeCrossHostAttachmentTraffic(page, sourceHost.port);
      const previousDestinationConfig = await destinationClient.getDaemonConfig();
      cleanup.push(() =>
        destinationClient.patchDaemonConfig({
          pluginsEnabled: previousDestinationConfig.config.pluginsEnabled ?? false,
        }),
      );
      cleanup.push(async () => {
        const installed = (await destinationClient.getDaemonConfig()).config.plugins?.[
          "test-attachment-source"
        ];
        if (installed?.path === plugin.directory)
          await destinationClient.removePlugin("test-attachment-source");
      });
      await sourceClient.patchDaemonConfig({ pluginsEnabled: true });
      await sourceClient.installDirectoryPlugin(plugin.directory);
      await destinationClient.patchDaemonConfig({ pluginsEnabled: true });
      await destinationClient.installDirectoryPlugin(plugin.directory);
      await gotoAppShell(page);
      await addConnectedHostAndReload(page, {
        serverId: sourceHost.serverId,
        label: "Secondary",
        port: sourceHost.port,
        primaryLabel: "Primary",
      });
      await approveClientPluginsInUi(page, ["test-attachment-source", "test-attachment-source"]);
      await waitForSidebarHydration(page);
      await switchWorkspaceViaSidebar({
        page,
        serverId: getServerId(),
        workspaceId: workspace.workspaceId,
      });
      await clickNewChat(page);
      await expectComposerVisible(page);

      await expect(
        page.getByRole("button", { name: "Attach Conversation context", exact: true }),
      ).toHaveCount(1);
      await expect(
        page.getByRole("button", { name: "Attach Conversation context from Secondary" }),
      ).toHaveCount(0);
      const openRemotePicker = async () => {
        await openAttachmentMenu(page);
        await page
          .getByRole("menuitem", { name: "Attach Conversation context from Secondary" })
          .click();
      };
      await openRemotePicker();
      const approveRemoteSearch = page.getByRole("option", {
        name: "Search Conversation context on Secondary",
      });
      await expect(approveRemoteSearch).toBeVisible();
      const disclosureText =
        "Readable results will be copied to this app. Your selected snapshot goes to the destination host when you send.";
      const disclosure = page.getByText(disclosureText, { exact: true });
      await expect(disclosure).toBeVisible();
      await expect(approveRemoteSearch).toHaveAccessibleDescription(disclosureText);
      await expect(approveRemoteSearch).not.toContainText("Readable results");
      const disclosureLineCount = await disclosure.evaluate((element) => {
        const range = element.ownerDocument.createRange();
        range.selectNodeContents(element);
        const lineTops = new Set<number>();
        for (const rect of range.getClientRects()) lineTops.add(rect.top);
        return lineTops.size;
      });
      expect(disclosureLineCount).toBeGreaterThan(1);
      await expect(page.getByText("Example conversation")).toHaveCount(0);
      traffic.expectSearchNotStarted();
      await info.attach("cross-host-consent", {
        body: await page
          .getByTestId("combobox-desktop-container")
          .screenshot({ animations: "disabled" }),
        contentType: "image/png",
      });

      await approveRemoteSearch.click();
      await expect(page.getByPlaceholder("Search conversations")).toBeVisible();
      await expect(disclosure).toHaveCount(0);
      const result = page.getByRole("option", { name: /^Example conversation/ });
      await expect(result).toBeVisible({ timeout: 30_000 });
      await expect(result).toContainText("Example workspace");
      await expect(page.getByTestId("plugin-attachment-source-host")).toHaveText("Secondary");
      await traffic.expectSearchStarted();
      await result.click();
      const attachment = page.getByTestId("composer-plugin-resource-attachment-pill");
      await expect(attachment).toContainText(/^Secondary · Example conversation/);
      await info.attach("cross-host-attachment-chip", {
        body: await attachment.screenshot({ animations: "disabled" }),
        contentType: "image/png",
      });

      await openRemotePicker();
      await approveRemoteSearch.click();
      await expect(result).toBeVisible();
      await sourceHost.close();
      const offline = page.getByText("Source host Secondary is offline", { exact: true });
      await expect(offline).toBeVisible();
      await expect(result).toHaveCount(0);

      await page.keyboard.press("Escape");
      await expect(offline).toHaveCount(0);
      await openRemotePicker();
      await approveRemoteSearch.click();
      await expect(offline).toBeVisible();
      await expect(result).toHaveCount(0);
      await page.keyboard.press("Escape");
      await expect(offline).toHaveCount(0);
      await expect(page.getByTestId("composer-plugin-resource-attachment-pill")).toContainText(
        "Example conversation",
      );
      await submitMessage(page, "Use the attached conversation.");
      await traffic.expectSnapshotSubmittedToDestination();
    } catch (error) {
      journeyFailed = true;
      journeyError = error;
    }
    const errors: unknown[] = [];
    for (const release of cleanup.toReversed()) {
      try {
        await release();
      } catch (error) {
        errors.push(error);
      }
    }
    if (journeyFailed) {
      if (errors.length)
        console.error(new AggregateError(errors, "Cross-host attachment cleanup failed"));
      throw journeyError;
    }
    if (errors.length) throw new AggregateError(errors, "Cross-host attachment cleanup failed");
  });

  test("compact agent attachment picker keeps the workspace and source host visible", async ({
    page,
  }, info) => {
    await withAttachmentSourceFixture(page, info, async (context) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await context.openShortcut();
      await context.expectPickerLabels("compact");
      await context.attachDefaultResult("compact");
    });
  });

  test("failed attachment source setup releases its workspace", async ({ page }, info) => {
    const observer = await connectNewWorkspaceDaemonClient({ ownProjects: false });
    let seeded: { workspaceId: string; repoPath: string } | undefined;
    try {
      await expect(
        withAttachmentSourceFixture(page, info, async () => {}, {
          fixtureName: "missing-attachment-source",
          onWorkspaceCreated(workspace) {
            seeded = workspace;
          },
        }),
      ).rejects.toThrow();
      expect(seeded).toBeDefined();
      expect(existsSync(seeded!.repoPath)).toBe(false);
      const remaining = await observer.fetchWorkspaces();
      expect(remaining.entries.some((entry) => entry.id === seeded!.workspaceId)).toBe(false);
    } finally {
      await observer.close();
    }
  });

  test("failed attachment source startup removes its configured plugin", async ({ page }, info) => {
    const client = await connectNewWorkspaceDaemonClient({ ownProjects: false });
    try {
      const before = (await client.getDaemonConfig()).config;
      await expect(
        withAttachmentSourceFixture(page, info, async () => {}, {
          fixtureName: "attachment-source-failed-startup",
        }),
      ).rejects.toThrow("Intentional attachment source startup failure");
      const after = (await client.getDaemonConfig()).config;
      expect(after.plugins?.["test-attachment-source"]).toBeUndefined();
      expect(after.pluginsEnabled).toBe(before.pluginsEnabled);
    } finally {
      await client.close();
    }
  });
});
