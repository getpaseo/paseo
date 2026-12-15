import { existsSync } from "node:fs";
import { expect, test } from "../support/fixtures";
import { clickNewChat } from "../support/helpers/launcher";
import { expectComposerVisible } from "../support/helpers/composer";
import { expectAgentIdle } from "../support/helpers/agent-stream";
import {
  openAttachmentMenu,
  expectAttachmentSheetRowsOnTitleRail,
  openGithubPickerFromMenu,
  attachImageFromMenu,
  expectAttachmentPill,
  removeAttachmentPill,
  openImageLightbox,
  closeImageLightbox,
  pressInterruptShortcut,
  blurComposerInput,
  expectComposerDraft,
  expectComposerDisabled,
  expectComposerEditable,
  expectComposerFocused,
  expectComposerNotFocused,
  expectAttachButtonDisabled,
  fillComposerDraft,
  dropFileOnComposer,
  pasteFilesIntoComposer,
  sendDraftToQueue,
  expectQueuedMessageButton,
  startRunningMockAgent,
  selectGithubOption,
  expectGithubAttachmentPill,
  openGithubWorkspace,
  submitMessage,
} from "../support/helpers/composer";
import {
  delayBrowserAgentCreatedStatus,
  openNewWorkspaceComposer,
} from "../support/helpers/new-workspace";
import { gotoAppShell } from "../support/helpers/app";
import {
  waitForSidebarHydration,
  switchWorkspaceViaSidebar,
} from "../support/helpers/workspace-ui";
import { seedWorkspace } from "../support/helpers/seed-client";
import { hasGithubAuth, createTempGithubRepo } from "../support/helpers/github-fixtures";
import { getServerId } from "../support/helpers/server-id";
import { openFileExplorer } from "../support/helpers/file-explorer";
import { attachFileFromMenu, controlFileUploadCompletion } from "../support/helpers/composer";
import {
  observeCrossHostAttachmentTraffic,
  withAttachmentSourceFixture,
} from "../support/helpers/attachment-source";
import { startIsolatedHostDaemon } from "../support/helpers/isolated-host-daemon";
import { connectNewWorkspaceDaemonClient } from "../support/helpers/new-workspace";
import { copyPluginFixture } from "../support/helpers/plugin-fixture";
import { approveClientPluginsInUi } from "../support/helpers/plugin-execution-approval";
import { addConnectedHostAndReload } from "../support/helpers/hosts";

const MINIMAL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

const TEST_IMAGE = { name: "test.png", mimeType: "image/png", buffer: MINIMAL_PNG };
const TEST_JSON = {
  name: "config.json",
  mimeType: "application/json",
  buffer: Buffer.from(JSON.stringify({ composer: "drop" })),
};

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
      await expect(attachment).toContainText("Secondary");
      await expect(attachment).toContainText("Example conversation");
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

  test("selected file shows a loading attachment until upload is acknowledged", async ({
    page,
    withWorkspace,
  }) => {
    const upload = await controlFileUploadCompletion(page);
    const workspace = await withWorkspace({ prefix: "attach-upload-pending-" });
    await workspace.navigateTo();
    await clickNewChat(page);
    await expectComposerVisible(page);

    upload.hold();
    await attachFileFromMenu(page, TEST_JSON);
    await upload.waitForUpload();

    const pending = page.getByTestId("composer-pending-file-attachment");
    await expect(pending).toContainText(TEST_JSON.name);
    await expect(pending.getByRole("progressbar")).toBeVisible();
    await expect(page.getByTestId("composer-file-attachment-pill")).toHaveCount(0);

    upload.complete();
    await expect(pending).toHaveCount(0);
    await expect(page.getByTestId("composer-file-attachment-pill")).toContainText(TEST_JSON.name);
    await expectComposerEditable(page);
  });

  test("compact Plus menu aligns attachment rows with its sheet title", async ({
    page,
    withWorkspace,
  }) => {
    test.setTimeout(60_000);
    const workspace = await withWorkspace({ prefix: "attach-sheet-rails-" });
    await workspace.navigateTo();
    await clickNewChat(page);
    await expectComposerVisible(page);
    await page.setViewportSize({ width: 390, height: 844 });

    await openAttachmentMenu(page);

    await expectAttachmentSheetRowsOnTitleRail(page);
  });

  test("GitHub combobox does not render until the picker is opened", async ({
    page,
    withWorkspace,
  }) => {
    test.setTimeout(60_000);
    const workspace = await withWorkspace({ prefix: "attach-gh-lazy-" });
    await workspace.navigateTo();
    await clickNewChat(page);
    await expectComposerVisible(page);

    await expect(page.getByTestId("combobox-desktop-container")).not.toBeVisible();

    await openGithubPickerFromMenu(page);

    await expect(page.getByPlaceholder("Search issues and PRs...")).toBeVisible({ timeout: 5_000 });
    await expect(
      page.getByTestId("combobox-empty-text").or(page.getByText("Searching...")),
    ).toBeVisible({ timeout: 10_000 });
  });

  test("attaches an issue and a pull request from the repository picker", async ({ page }) => {
    test.setTimeout(120_000);
    if (!hasGithubAuth()) {
      test.skip(true, "GitHub auth not available in this environment");
    }
    const ghRepo = await createTempGithubRepo({
      category: "attachments",
      issues: [{ title: "fix: attachment issue" }],
      prs: [{ title: "feat: attachment pull request", state: "open" }],
    });
    const handle = await openGithubWorkspace(page, ghRepo.prs[0].localPath);
    try {
      await clickNewChat(page);
      await expectComposerVisible(page);
      // Choose from the repository list. Newly created repositories are not
      // necessarily available in GitHub's separate text-search index yet.
      await selectGithubOption(page, "", `issue:${ghRepo.issues[0].number}`);
      await expectGithubAttachmentPill(page, ghRepo.issues[0]);
      await selectGithubOption(page, "", `change_request:${ghRepo.prs[0].number}`);
      await expectGithubAttachmentPill(page, ghRepo.prs[0]);
      await expectGithubAttachmentPill(page, ghRepo.issues[0]);
    } finally {
      await handle.cleanup();
      await ghRepo.cleanup();
    }
  });

  test.fixme("workspace-review pill suppresses on X-click and reappears after send", async () => {
    // The review attachment is created via InlineReviewEditor in surface.tsx (addComment action).
    // Automating this requires: a workspace with staged changes, navigating to the diff panel,
    // hovering the gutter "+" button, typing a comment, and submitting. A dedicated
    // helpers/review.ts with addInlineReviewComment(page, filePath, lineNumber, comment) is
    // needed before this can be exercised end-to-end.
  });

  test("attaches files from the menu, clipboard, and drag and drop", async ({
    page,
    withWorkspace,
  }) => {
    test.setTimeout(60_000);
    const workspace = await withWorkspace({ prefix: "attach-lightbox-" });
    await workspace.navigateTo();
    await clickNewChat(page);
    await expectComposerVisible(page);

    await test.step("open the available attachment choices", async () => {
      await openAttachmentMenu(page);
      await expect(page.getByTestId("message-input-attachment-menu-item-image")).toBeVisible();
      await expect(page.getByTestId("message-input-attachment-menu-item-github")).toBeVisible();
      await page.keyboard.press("Escape");
    });

    await attachImageFromMenu(page, TEST_IMAGE);
    await expectAttachmentPill(page, "composer-image-attachment-pill");

    await openImageLightbox(page);
    await closeImageLightbox(page);

    await test.step("remove the image and attach a dropped file", async () => {
      await removeAttachmentPill(page, "composer-image-attachment-pill", "Remove image attachment");
      await expect(page.getByTestId("composer-image-attachment-pill")).toHaveCount(0);
      await blurComposerInput(page);
      await expectComposerNotFocused(page);
      await dropFileOnComposer(page, TEST_JSON);
      await expectAttachmentPill(page, "composer-file-attachment-pill");
      await expectComposerFocused(page);
    });

    await test.step("paste a Markdown file into the composer", async () => {
      const file = {
        name: "notes.md",
        mimeType: "text/markdown",
        buffer: Buffer.from("# Clipboard notes"),
      };
      const handled = await pasteFilesIntoComposer(page, [file]);
      await expect(page.getByText(file.name, { exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: file.name, exact: true })).toBeVisible();
      expect(handled).toBe(true);
      await expectComposerDraft(page, "");
    });

    await test.step("dropping an image focuses the composer", async () => {
      await blurComposerInput(page);
      await expectComposerNotFocused(page);
      await dropFileOnComposer(page, TEST_IMAGE);
      await expectAttachmentPill(page, "composer-image-attachment-pill");
      await expectComposerFocused(page);
    });

    await test.step("paste a file and an image together", async () => {
      await removeAttachmentPill(page, "composer-image-attachment-pill", "Remove image attachment");
      await expect(page.getByTestId("composer-image-attachment-pill")).toHaveCount(0);
      const file = { ...TEST_JSON, name: "clipboard.json" };
      await pasteFilesIntoComposer(page, [file, TEST_IMAGE]);
      await expect(page.getByRole("button", { name: file.name, exact: true })).toBeVisible();
      await expectAttachmentPill(page, "composer-image-attachment-pill");
    });
  });

  test("dropped JSON file renders as a file attachment in New Workspace", async ({ page }) => {
    test.setTimeout(120_000);
    const workspace = await seedWorkspace({ repoPrefix: "attach-drop-new-workspace-" });

    try {
      await gotoAppShell(page);
      await waitForSidebarHydration(page);
      await switchWorkspaceViaSidebar({
        page,
        serverId: getServerId(),
        workspaceId: workspace.workspaceId,
      });

      await openNewWorkspaceComposer(page, {
        projectKey: workspace.projectKey,
        projectDisplayName: workspace.projectDisplayName,
      });

      await blurComposerInput(page);
      await expectComposerNotFocused(page);
      await dropFileOnComposer(page, TEST_JSON);

      await expectAttachmentPill(page, "composer-file-attachment-pill");
      await expectComposerFocused(page);
    } finally {
      await workspace.cleanup();
    }
  });

  test("submitting while agent is running queues the message and clears the draft", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const agent = await startRunningMockAgent(page, {
      prefix: "attach-queue-",
      model: "one-minute-stream",
      prompt: "Stay running for queue test.",
    });
    try {
      await fillComposerDraft(page, "queued draft text");
      await sendDraftToQueue(page);

      await expectQueuedMessageButton(page);
      await expectComposerDraft(page, "");
    } finally {
      await agent.cleanup();
    }
  });

  test("Escape interrupt cancels the running agent and preserves composer draft", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const agent = await startRunningMockAgent(page, {
      prefix: "attach-interrupt-",
      model: "ten-second-stream",
      prompt: "Stay running for interrupt test.",
    });
    try {
      await fillComposerDraft(page, "preserve me");
      await pressInterruptShortcut(page);

      await expectAgentIdle(page, 15_000);
      await expectComposerDraft(page, "preserve me");
    } finally {
      await agent.cleanup();
    }
  });

  test("Escape cancels file creation without interrupting the running agent", async ({ page }) => {
    test.setTimeout(120_000);
    const agent = await startRunningMockAgent(page, {
      prefix: "file-create-escape-",
      model: "one-minute-stream",
      prompt: "Stay running while a file draft is cancelled.",
    });
    try {
      await openFileExplorer(page);
      await page.getByTestId("files-new-file").click();
      const nameInput = page.getByTestId("file-explorer-name-input");
      await expect(nameInput).toBeVisible();

      await nameInput.press("Escape");

      await expect(nameInput).toBeHidden();
      await expect(page.getByRole("button", { name: /stop|cancel/i }).first()).toBeVisible();
    } finally {
      await agent.cleanup();
    }
  });

  test("composer is locked while new workspace agent is being created", async ({ page }) => {
    test.setTimeout(120_000);
    const serverId = getServerId();

    const agentCreatedDelay = await delayBrowserAgentCreatedStatus(page);
    const workspace = await seedWorkspace({ repoPrefix: "attach-lock-" });

    try {
      await gotoAppShell(page);
      await waitForSidebarHydration(page);
      await switchWorkspaceViaSidebar({
        page,
        serverId,
        workspaceId: workspace.workspaceId,
      });

      await openNewWorkspaceComposer(page, {
        projectKey: workspace.projectKey,
        projectDisplayName: workspace.projectDisplayName,
      });
      await fillComposerDraft(page, "lock test prompt");
      const createButton = page
        .getByTestId("message-input-root")
        .getByRole("button", { name: "Create" });
      await expect(createButton).toBeVisible({ timeout: 30_000 });
      await createButton.click();

      await agentCreatedDelay.waitForCreateRequest();
      await agentCreatedDelay.waitForDelayedCreatedStatus();

      await expectComposerDisabled(page);
      await expectAttachButtonDisabled(page);

      agentCreatedDelay.release();

      await expectComposerEditable(page);
    } finally {
      agentCreatedDelay.release();
      await workspace.cleanup();
    }
  });
});
