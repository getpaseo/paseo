import { readFile } from "node:fs/promises";
import { observeFileUploads } from "../support/helpers/file-uploads";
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
  test("large clipboard text uploads exact bytes and retries a real upload failure", async ({
    page,
    withWorkspace,
  }, testInfo) => {
    test.setTimeout(120_000);
    const uploads = await observeFileUploads(page);
    const workspace = await withWorkspace({ prefix: "attach-large-paste-" });
    await workspace.navigateTo();
    await clickNewChat(page);
    await expectComposerVisible(page);
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    const input = page.getByRole("textbox", { name: "Message agent..." }).first();
    await input.fill("keep this draft");
    const text = "中文🙂 code\r\n  ".repeat(100_000);
    await page.evaluate((value) => navigator.clipboard.writeText(value), text);
    await input.press("ControlOrMeta+V");
    await expect(page.getByTestId("composer-file-attachment-pill")).toHaveCount(1);
    await expect(input).toHaveValue("keep this draft");
    await expect.poll(() => uploads.uploadedPaths.length).toBe(1);
    expect(await readFile(uploads.uploadedPaths[0], "utf8")).toBe(text);
    await page.screenshot({ path: testInfo.outputPath("large-paste-attached.png") });

    // Corrupt one size declaration so the real daemon rejects the transferred bytes.
    uploads.failNextUpload();
    await page.evaluate((value) => navigator.clipboard.writeText(value), text);
    await input.press("ControlOrMeta+V");
    const failed = page.getByTestId("composer-failed-file-attachment");
    await expect(failed).toBeVisible();
    await expect(failed).toContainText("Upload failed. Retry or remove.");
    await expect(input).toHaveValue("keep this draft");
    await expect(page.getByRole("button", { name: "Send message", exact: true })).toBeDisabled();
    await page.screenshot({ path: testInfo.outputPath("large-paste-upload-failed.png") });
    // Replace the clipboard to prove retry retains the original content.
    await page.evaluate(() => navigator.clipboard.writeText("different clipboard"));
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(page.getByTestId("composer-failed-file-attachment")).toHaveCount(0);
    await expect(page.getByTestId("composer-file-attachment-pill")).toHaveCount(2);
    await expect.poll(() => uploads.uploadedPaths.length).toBe(2);
    expect(await readFile(uploads.uploadedPaths[1], "utf8")).toBe(text);
    await expect(input).toHaveValue("keep this draft");
    await expect(page.getByRole("button", { name: "Send message", exact: true })).toBeEnabled();
    await page.screenshot({ path: testInfo.outputPath("large-paste-retried.png") });
  });

  test("clipboard length boundary matches Codex plain text at 5000 UTF-16 units", async ({
    page,
    withWorkspace,
  }) => {
    const workspace = await withWorkspace({ prefix: "attach-paste-boundary-" });
    await workspace.navigateTo();
    await clickNewChat(page);
    await expectComposerVisible(page);
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    const input = page.getByRole("textbox", { name: "Message agent..." }).first();
    for (const length of [4999, 5000, 5001]) {
      const text = "🙂".repeat(Math.floor(length / 2)) + (length % 2 ? "a" : "");
      await input.fill("left replace right");
      await input.evaluate((element: HTMLTextAreaElement) => element.setSelectionRange(5, 12));
      await page.evaluate((value) => navigator.clipboard.writeText(value), text);
      await input.press("ControlOrMeta+V");
      await expect(input).toHaveValue(
        length < 5000 ? "left " + text + " right" : "left replace right",
      );
      await expect(page.getByTestId("composer-file-attachment-pill")).toHaveCount(
        Math.max(0, length - 4999),
      );
    }
  });

  test("short and mixed clipboard pastes replace the selection without losing the image", async ({
    page,
    withWorkspace,
  }) => {
    const workspace = await withWorkspace({ prefix: "attach-mixed-paste-" });
    await workspace.navigateTo();
    await clickNewChat(page);
    await expectComposerVisible(page);
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    const input = page.getByRole("textbox", { name: "Message agent..." }).first();
    await input.fill("left replace right");
    await input.evaluate((element: HTMLTextAreaElement) => element.setSelectionRange(5, 12));
    await page.evaluate(() => navigator.clipboard.writeText("short"));
    await input.press("ControlOrMeta+V");
    await expect(input).toHaveValue("left short right");
    await expect(page.getByTestId("composer-file-attachment-pill")).toHaveCount(0);
    await input.evaluate((element: HTMLTextAreaElement) => element.setSelectionRange(5, 10));
    await page.evaluate(async (png) => {
      await navigator.clipboard.write([
        new ClipboardItem({
          "text/plain": new Blob(["caption"], { type: "text/plain" }),
          "image/png": new Blob([new Uint8Array(png)], { type: "image/png" }),
        }),
      ]);
    }, Array.from(MINIMAL_PNG));
    await input.press("ControlOrMeta+V");
    await expect(input).toHaveValue("left caption right");
    await expect(page.getByTestId("composer-image-attachment-pill")).toHaveCount(1);
  });

  test("large clipboard attachments survive queue editing and draft reload", async ({ page }) => {
    test.setTimeout(120_000);
    const agent = await startRunningMockAgent(page, {
      prefix: "attach-paste-queue-",
      model: "one-minute-stream",
      prompt: "Stay running for paste queue test.",
    });
    try {
      await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
      const input = page.getByRole("textbox", { name: "Message agent..." }).first();
      await input.fill("queued attachment");
      await page.evaluate(() => navigator.clipboard.writeText("q".repeat(5_000)));
      await input.press("ControlOrMeta+V");
      const pill = page.getByTestId("composer-file-attachment-pill");
      await expect(pill).toHaveCount(1);
      const fileName = await pill.innerText();
      await sendDraftToQueue(page);
      await expectQueuedMessageButton(page);
      await expect(pill).toHaveCount(0);
      await page.getByRole("button", { name: "Edit queued message", exact: true }).click();
      await expect(input).toHaveValue("queued attachment");
      await expect(pill).toHaveText(fileName, { useInnerText: true });
      await page.reload();
      await expectComposerVisible(page);
      await expect(input).toHaveValue("queued attachment");
      await expect(pill).toHaveText(fileName, { useInnerText: true });
      await input.press("Enter");
      await expect(input).toHaveValue("");
      await expect(pill).toHaveCount(0);
      await expect(page.getByText(fileName.split("\n")[0], { exact: true })).toBeVisible();
    } finally {
      await agent.cleanup();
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
