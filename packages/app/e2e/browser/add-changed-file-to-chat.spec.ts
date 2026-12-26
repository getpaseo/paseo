import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { gateNextAgentMessage } from "../support/helpers/agent-message-gate";
import {
  dropFileOnComposer,
  expectComposerText,
  submitMessage,
  visibleComposerLocator,
} from "../support/helpers/composer";
import { expectAgentIdle } from "../support/helpers/agent-stream";
import {
  fileExplorerEntry,
  fileExplorerTree,
  openFileExplorer,
} from "../support/helpers/file-explorer";
import type { Locator } from "@playwright/test";
import { test, expect, type Page } from "../support/fixtures";
import { seedMockAgentWorkspace, openAgentRoute } from "../support/helpers/mock-agent";
import {
  dragChipTo,
  ensureWorkspaceAgentPaneVisible,
  openChangesPanel,
  openChangesTreePanel,
} from "../support/helpers/workspace-tabs";

for (const width of [1400, 390]) {
  test(`adds a changed file to the focused chat without replacing its composer draft at ${width}px`, async ({
    page,
  }) => {
    const workspace = await seedMockAgentWorkspace({
      repoPrefix: "add-file-to-chat-",
      title: "Target chat",
    });
    const relativePath = "src/changed file.ts";

    try {
      await mkdir(path.join(workspace.cwd, "src"), { recursive: true });
      await writeFile(path.join(workspace.cwd, relativePath), "export const changed = true;\n");
      await workspace.client.checkoutRefresh(workspace.cwd);

      await page.setViewportSize({ width, height: 900 });
      await openAgentRoute(page, {
        workspaceId: workspace.workspaceId,
        agentId: workspace.agentId,
      });

      const agentComposer = visibleComposerLocator(page);
      await expect(agentComposer).toBeEditable({ timeout: 30_000 });
      await agentComposer.fill("Preserve this thought");

      if (width < 600) await openChangesTreePanel(page);
      else await openChangesPanel(page);
      const changedFile = page.getByTestId("diff-file-0-toggle");
      await expect(changedFile).toBeVisible({ timeout: 30_000 });
      await page.getByTestId("diff-file-0-toggle").click({ button: "right" });
      await page.getByTestId("diff-file-0-add-to-chat").click();

      const attachment = page.getByTestId("composer-workspace-file-attachment-pill");
      if (width < 600)
        await expect(
          page.getByTestId("workspace-explorer-sidebar").filter({ visible: true }),
        ).toHaveCount(0);
      await expect(attachment).toContainText("changed file.ts");
      await expectComposerText(agentComposer, "Preserve this thought");
      if (width >= 600) await expect(agentComposer).toBeFocused();
      else await expect(agentComposer).toBeEditable();
    } finally {
      await workspace.cleanup();
    }
  });
}

async function addChangedFileToChat(page: Page) {
  await openChangesPanel(page);
  await page.getByTestId("diff-file-0-toggle").click({ button: "right" });
  await page.getByTestId("diff-file-0-add-to-chat").click();
}

async function expectFollowUpAttachment(page: Page) {
  await expect(page.getByTestId("composer-workspace-file-attachment-pill")).toContainText(
    "follow-up.ts",
  );
}

test("keeps a file added from Changes when an earlier send fails", async ({ page }) => {
  const gate = await gateNextAgentMessage(page);
  const workspace = await seedMockAgentWorkspace({
    repoPrefix: "attachment-during-send-",
    title: "Target chat",
    featureValues: { mockPromptRejections: 1 },
  });

  try {
    await writeFile(path.join(workspace.cwd, "follow-up.ts"), "export const followUp = true;\n");
    await workspace.client.checkoutRefresh(workspace.cwd);
    await openAgentRoute(page, workspace);
    await expectAgentIdle(page);
    await submitMessage(page, "Send this first.");
    await gate.waitForRequest();

    await addChangedFileToChat(page);
    await expectFollowUpAttachment(page);

    gate.accept();
    await expect(
      page.getByRole("alert").filter({ hasText: "Requested mock prompt rejection" }),
    ).toBeVisible();
    await expectFollowUpAttachment(page);
    await expectComposerText(page, "");
  } finally {
    await workspace.cleanup();
  }
});

async function dragElementToComposer(
  page: Page,
  source: Locator,
  options?: { cancelWithEscape?: boolean; expectedPreview?: string },
): Promise<void> {
  const composer = visibleComposerLocator(page);
  await expect(source).toBeVisible({ timeout: 30_000 });
  await expect(composer).toBeVisible({ timeout: 30_000 });

  const sourceBox = await source.boundingBox();
  const targetBox = await composer.boundingBox();
  if (!sourceBox || !targetBox) {
    throw new Error("Workspace file drag requires visible source and composer target");
  }

  const startX = sourceBox.x + sourceBox.width / 2;
  const startY = sourceBox.y + sourceBox.height / 2;
  const endX = targetBox.x + targetBox.width / 2;
  const endY = targetBox.y + targetBox.height / 2;

  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX - 12, startY);
  if (options?.expectedPreview) {
    await expect(page.getByTestId("workspace-file-drag-preview")).toContainText(
      options.expectedPreview,
    );
  }
  await page.mouse.move(endX, endY, { steps: 12 });

  if (options?.cancelWithEscape) {
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("workspace-file-drag-preview")).toHaveCount(0);
    await page.mouse.up();
    return;
  }

  await page.mouse.up();
  await expect(page.getByTestId("workspace-file-drag-preview")).toHaveCount(0);
}

async function scrollExplorerUntilVisible(page: Page, fileName: string): Promise<Locator> {
  const tree = fileExplorerTree(page);
  const entry = fileExplorerEntry(page, fileName);
  const box = await tree.boundingBox();
  if (!box) throw new Error("File explorer tree has no bounding box");

  const readScrollState = () =>
    tree.evaluate((el) => ({
      scrollTop: el.scrollTop,
      maxScrollTop: Math.max(0, el.scrollHeight - el.clientHeight),
    }));

  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let step = 0; step < 25; step += 1) {
    const entryBox = (await entry.count()) > 0 ? await entry.boundingBox() : null;
    if (entryBox && entryBox.y >= box.y && entryBox.y + entryBox.height <= box.y + box.height) {
      break;
    }
    const before = await readScrollState();
    await page.mouse.wheel(0, 320);
    if (before.scrollTop < before.maxScrollTop) {
      await expect
        .poll(async () => (await readScrollState()).scrollTop, { timeout: 2_000 })
        .toBeGreaterThan(before.scrollTop);
    } else {
      break;
    }
  }
  await entry.scrollIntoViewIfNeeded();
  await expect.poll(async () => (await readScrollState()).scrollTop).toBeGreaterThan(0);
  await expect(entry).toBeVisible({ timeout: 10_000 });
  return entry;
}

function workspaceFilePills(page: Page) {
  return page.getByTestId("composer-workspace-file-attachment-pill");
}

test("drags workspace files from Explorer, scrolled Explorer, and Diff headers into Chat Composer alongside OS file drops", async ({
  page,
}) => {
  const workspace = await seedMockAgentWorkspace({
    repoPrefix: "dnd-workspace-file-",
    title: "Drag target chat",
  });

  try {
    await writeFile(path.join(workspace.cwd, "alpha-top.ts"), "export const top = 1;\n");
    await writeFile(path.join(workspace.cwd, "diff-header.ts"), "export const diffed = true;\n");
    await writeFile(
      path.join(workspace.cwd, "diff-doc-header.ts"),
      "export const diffDoc = true;\n",
    );
    for (let i = 1; i <= 40; i += 1) {
      const padded = String(i).padStart(2, "0");
      await writeFile(
        path.join(workspace.cwd, `item-${padded}.ts`),
        `export const item${padded} = ${i};\n`,
      );
    }
    await workspace.client.checkoutRefresh(workspace.cwd);

    await page.setViewportSize({ width: 1400, height: 900 });
    await openAgentRoute(page, {
      workspaceId: workspace.workspaceId,
      agentId: workspace.agentId,
    });
    await expect(visibleComposerLocator(page)).toBeEditable({ timeout: 30_000 });

    await test.step("dragging a file from File Explorer attaches it without opening a file tab", async () => {
      await openFileExplorer(page);
      await dragElementToComposer(page, fileExplorerEntry(page, "alpha-top.ts"), {
        expectedPreview: "alpha-top.ts",
      });

      await expect(workspaceFilePills(page).filter({ hasText: "alpha-top.ts" })).toBeVisible();
      await expect(page.getByTestId("workspace-tab-file_alpha-top.ts")).toHaveCount(0);
    });

    await test.step("pressing Escape mid-drag cancels cleanly without attaching", async () => {
      await dragElementToComposer(page, fileExplorerEntry(page, "item-01.ts"), {
        expectedPreview: "item-01.ts",
        cancelWithEscape: true,
      });

      await expect(workspaceFilePills(page).filter({ hasText: "item-01.ts" })).toHaveCount(0);
    });

    await test.step("dragging a file from a scrolled File Explorer attaches it", async () => {
      const scrolledEntry = await scrollExplorerUntilVisible(page, "item-38.ts");
      await dragElementToComposer(page, scrolledEntry, {
        expectedPreview: "item-38.ts",
      });

      await expect(workspaceFilePills(page).filter({ hasText: "item-38.ts" })).toBeVisible();
      await expect(page.getByTestId("workspace-tab-file_item-38.ts")).toHaveCount(0);
    });

    await test.step("dragging a Changed Files tree row attaches it to Chat Composer", async () => {
      await openChangesTreePanel(page);
      const changedTreeRow = page
        .locator('[data-testid^="diff-tree-file-"][data-testid$="-toggle"]')
        .filter({ hasText: "diff-header.ts" })
        .first();
      await expect(changedTreeRow).toBeVisible({ timeout: 30_000 });
      await dragElementToComposer(page, changedTreeRow, {
        expectedPreview: "diff-header.ts",
      });

      await expect(workspaceFilePills(page).filter({ hasText: "diff-header.ts" })).toBeVisible();
    });

    await test.step("dragging a split Diff document file header attaches it without collapsing the diff", async () => {
      await openChangesPanel(page);
      const diffTab = page
        .getByTestId("workspace-tab-working_diff")
        .filter({ visible: true })
        .first();
      const mainPane = page.getByTestId("workspace-pane-main").first();
      const mainBox = await mainPane.boundingBox();
      if (!mainBox) throw new Error("Main pane has no bounding box");
      await dragChipTo(page, diffTab, {
        x: mainBox.x + mainBox.width * 0.85,
        y: mainBox.y + mainBox.height / 2,
      });
      await ensureWorkspaceAgentPaneVisible(page);

      const diffHeader = page
        .locator(
          '[data-testid^="diff-file-"][data-testid$="-toggle"][aria-label*="diff-doc-header.ts"]',
        )
        .first();
      await expect(diffHeader).toBeVisible({ timeout: 30_000 });
      await dragElementToComposer(page, diffHeader, {
        expectedPreview: "diff-doc-header.ts",
      });

      await expect(
        page.getByTestId("composer-attachment-tray").getByText("4 attachments"),
      ).toBeVisible();
      await page.getByTestId("composer-attachment-tray").getByText("4 attachments").click();
      await expect(
        page.getByText("diff-doc-header.ts", { exact: true }).filter({ visible: true }).first(),
      ).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(diffHeader).toHaveAttribute("aria-expanded", "true");
    });

    await test.step("external OS file drops still attach through FileDropZone", async () => {
      await dropFileOnComposer(page, {
        name: "external-drop.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("dropped from host OS\n"),
      });

      await expect(
        page.getByTestId("composer-attachment-tray").getByText("5 attachments"),
      ).toBeVisible();
      await page.getByTestId("composer-attachment-tray").getByText("5 attachments").click();
      await expect(
        page.getByText("external-drop.txt", { exact: true }).filter({ visible: true }).first(),
      ).toBeVisible();
    });
  } finally {
    await workspace.cleanup();
  }
});
