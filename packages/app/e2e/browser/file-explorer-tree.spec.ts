import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { getE2EDaemonPort } from "../support/helpers/daemon-port";
import {
  getOrInstallDaemonWebSocketGate,
  type DaemonWebSocketGate,
} from "../support/helpers/daemon-websocket-gate";
import {
  collapseFolder,
  downloadFileFromExplorer,
  downloadFileFromPreview,
  expandFolder,
  expectExplorerEntryHidden,
  expectExplorerEntryVisible,
  expectFileTabOpen,
  expectWorkspaceFileDraggable,
  fileExplorerEntry,
  fileExplorerTree,
  openFileExplorer,
  openFileFromExplorer,
} from "../support/helpers/file-explorer";
import { gotoWorkspace } from "../support/helpers/launcher";
import { seedWorkspace, type SeededWorkspace } from "../support/helpers/seed-client";
import { openChangesPanel } from "../support/helpers/workspace-tabs";

function filterInput(page: Page): Locator {
  return page.getByTestId("files-filter-input");
}

function filterMatches(page: Page): Locator {
  return page.locator('[data-testid^="file-filter-row-"][aria-selected]');
}

function filterMatch(page: Page, name: string): Locator {
  return filterMatches(page).filter({ hasText: name });
}

async function releaseAndFlushDirectoryListing(
  page: Page,
  gate: DaemonWebSocketGate,
  staleDirectory: string,
  barrier: { folder: string; entry: string },
): Promise<void> {
  const freshListing = gate.waitForNextDirectoryListingResponse(barrier.folder);
  gate.releaseHeldDirectoryListingResponse(staleDirectory);
  await expandFolder(page, barrier.folder);
  // Confirm a real post-release listing reply crossed the gate (not a cache hit)
  // so FIFO delivery guarantees the stale reply was already dispatched.
  await freshListing;
  await expectExplorerEntryVisible(page, barrier.entry);
}

async function readClipboardText(page: Page): Promise<string> {
  return page.evaluate(() => navigator.clipboard.readText());
}

async function refreshFiles(page: Page): Promise<void> {
  const refresh = page.getByRole("button", { name: "Refresh files", exact: true });
  await refresh.click();
  await expect(refresh).toBeEnabled();
}

async function rightClickExplorerEmptyArea(page: Page): Promise<void> {
  const emptyArea = page.getByTestId("files-empty-area");
  await expect(emptyArea).toBeVisible();
  const bounds = await emptyArea.boundingBox();
  if (!bounds) throw new Error("Explorer empty area has no bounding box");
  await emptyArea.click({
    button: "right",
    position: { x: bounds.width / 2, y: bounds.height - 24 },
  });
}

async function failNextDeleteRequest(page: Page): Promise<void> {
  const gate = await getOrInstallDaemonWebSocketGate(page);
  gate.replyToNextClientRequest(
    (request) => request.type === "fs.entry.delete.request",
    (request) => ({
      type: "fs.entry.delete.response",
      payload: {
        cwd: request.cwd,
        path: request.path,
        success: false,
        error: "Injected delete failure",
      },
    }),
  );
}

async function hideContextActionCapabilities(page: Page): Promise<void> {
  const gate = await getOrInstallDaemonWebSocketGate(page);
  gate.setServerMessageTransformer((message) => {
    if (message.type !== "status" || !message.payload || typeof message.payload !== "object") {
      return false;
    }
    const payload = message.payload as { status?: string; features?: Record<string, unknown> };
    if (payload.status !== "server_info") return false;
    payload.features = {
      ...payload.features,
      fsEntryOps: false,
      fsEntryDuplicate: false,
      checkoutDiscardChanges: false,
    };
    return true;
  });
}

async function disconnectNextContextAction(page: Page): Promise<{ wait: () => Promise<void> }> {
  const gate = await getOrInstallDaemonWebSocketGate(page);
  return gate.closeOnNextClientRequest(
    (request) => {
      const type = typeof request.type === "string" ? request.type : "";
      return type.startsWith("fs.entry.") || type === "checkout.discard_changes.request";
    },
    {
      code: 1008,
      reason: "Context action connection failed",
    },
  );
}

test.describe("file explorer collapse and refresh", () => {
  let workspace: SeededWorkspace;

  test.beforeEach(async () => {
    workspace = await seedWorkspace({
      repoPrefix: "file-explorer-collapse-",
      repo: {
        files: [
          { path: "assets/logo.png", content: "image bytes for explorer e2e\n" },
          { path: "docs/guide.md", content: "# Guide\n" },
        ],
      },
    });
  });

  test.afterEach(async () => {
    await workspace?.cleanup();
  });

  async function createFileOutsidePaseo(filePath: string): Promise<void> {
    await writeFile(path.join(workspace.repoPath, filePath), "# New output\n");
  }

  test("collapses an image folder and refreshes neighboring folder contents", async ({ page }) => {
    await gotoWorkspace(page, workspace.workspaceId);
    await openFileExplorer(page);

    await test.step("Collapse the parent of an open image and expand another folder", async () => {
      await expandFolder(page, "assets");
      await expectExplorerEntryVisible(page, "logo.png");

      await openFileFromExplorer(page, "logo.png");
      await expectFileTabOpen(page, "assets/logo.png");

      await collapseFolder(page, "assets");
      await expectExplorerEntryHidden(page, "logo.png");

      await expandFolder(page, "docs");
      await expectExplorerEntryVisible(page, "guide.md");
    });

    await test.step("Refresh and reopen the cached folder after a file is created", async () => {
      await collapseFolder(page, "docs");
      await expectExplorerEntryHidden(page, "guide.md");
      await createFileOutsidePaseo("docs/NEW.md");
      await refreshFiles(page);
      await expandFolder(page, "docs");
      await expectExplorerEntryVisible(page, "guide.md");
      await expectExplorerEntryVisible(page, "NEW.md");
    });

    await test.step("Refresh the expanded folder after another file is created", async () => {
      await createFileOutsidePaseo("docs/NEXT.md");
      await refreshFiles(page);
      await expectExplorerEntryVisible(page, "NEXT.md");
    });
  });

  test("Files Refresh drops an expanded folder deleted outside Paseo", async ({ page }) => {
    await gotoWorkspace(page, workspace.workspaceId);
    await openFileExplorer(page);
    await expandFolder(page, "assets");
    await expectExplorerEntryVisible(page, "logo.png");
    await expandFolder(page, "docs");
    await expectExplorerEntryVisible(page, "guide.md");

    const docs = path.join(workspace.repoPath, "docs");
    await rm(docs, { recursive: true });
    await createFileOutsidePaseo("assets/NEW.md");
    await refreshFiles(page);
    await expectExplorerEntryVisible(page, "NEW.md");
    await expectExplorerEntryHidden(page, "docs");

    await mkdir(docs);
    await createFileOutsidePaseo("docs/replacement.md");
    await refreshFiles(page);
    await expectExplorerEntryVisible(page, "docs");
    await expectExplorerEntryHidden(page, "replacement.md");
    await expandFolder(page, "docs");
    await expectExplorerEntryVisible(page, "replacement.md");
    await expectExplorerEntryHidden(page, "guide.md");
  });

  test("Files Refresh ignores an old reply for a folder collapsed while loading", async ({
    page,
  }) => {
    const gate = await getOrInstallDaemonWebSocketGate(page);
    gate.holdNextDirectoryListingResponse("docs");
    await gotoWorkspace(page, workspace.workspaceId);
    await openFileExplorer(page);
    await expandFolder(page, "docs");
    await gate.waitForHeldDirectoryListingResponse("docs");
    await collapseFolder(page, "docs");
    await createFileOutsidePaseo("docs/DELAYED.md");
    await refreshFiles(page);
    await releaseAndFlushDirectoryListing(page, gate, "docs", {
      folder: "assets",
      entry: "logo.png",
    });
    await expandFolder(page, "docs");
    await expectExplorerEntryVisible(page, "DELAYED.md");
    await expectExplorerEntryVisible(page, "guide.md");
  });

  test("Files Refresh preserves expanded folders while their saved view is restoring", async ({
    page,
  }) => {
    const gate = await getOrInstallDaemonWebSocketGate(page);
    await gotoWorkspace(page, workspace.workspaceId);
    await openFileExplorer(page);
    await expandFolder(page, "docs");
    await expectExplorerEntryVisible(page, "guide.md");
    gate.holdNextDirectoryListingResponse("docs");
    await page.reload();
    await openFileExplorer(page);
    await gate.waitForHeldDirectoryListingResponse("docs");
    await createFileOutsidePaseo("docs/RESTORED.md");
    await refreshFiles(page);
    await expectExplorerEntryVisible(page, "RESTORED.md");
    await expectExplorerEntryVisible(page, "guide.md");
    await releaseAndFlushDirectoryListing(page, gate, "docs", {
      folder: "assets",
      entry: "logo.png",
    });
    await expectExplorerEntryVisible(page, "RESTORED.md");
    await expectExplorerEntryVisible(page, "guide.md");
  });
});

test.describe("file explorer filter", () => {
  let workspace: SeededWorkspace;

  test.beforeEach(async () => {
    workspace = await seedWorkspace({ repoPrefix: "file-explorer-filter-" });
    await mkdir(path.join(workspace.repoPath, "data/nested"), { recursive: true });
    await writeFile(path.join(workspace.repoPath, "data/nested/report.csv"), "name,total\n");
    await mkdir(path.join(workspace.repoPath, "docs"), { recursive: true });
    await writeFile(path.join(workspace.repoPath, "docs/guide.md"), "# Guide\n");
  });

  test.afterEach(async () => {
    await workspace?.cleanup();
  });

  test("finds files in collapsed folders and acts on them", async ({ page }) => {
    await gotoWorkspace(page, workspace.workspaceId);
    await openFileExplorer(page);
    await expandFolder(page, "docs");
    await expectExplorerEntryVisible(page, "guide.md");

    await filterInput(page).fill("report");
    await expect(filterMatches(page)).toHaveCount(1);
    await expect(filterMatch(page, "report.csv")).toContainText("data/nested");
    // Draggable onto the chat, like a tree row.
    await expectWorkspaceFileDraggable(page, filterMatch(page, "report.csv"), "report.csv");

    await filterMatch(page, "report.csv").click({ button: "right" });
    const menu = page.getByTestId(/file-filter-row-\d+-context-menu$/);
    for (const name of [
      "Reveal in Files",
      "Copy path",
      "Copy relative path",
      "Download",
      "Rename",
      "Delete",
    ]) {
      await expect(menu.getByRole("menuitem", { name, exact: true })).toBeVisible();
    }
    await expect(menu.getByRole("menuitem", { name: "New file", exact: true })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);

    await filterMatch(page, "report.csv").click();
    await expectFileTabOpen(page, "data/nested/report.csv");

    // Escape restores the tree with its expanded folders.
    await filterInput(page).press("Escape");
    await expect(filterInput(page)).toHaveValue("");
    await expectExplorerEntryVisible(page, "guide.md");
    await expectExplorerEntryHidden(page, "report.csv");

    // So does the clear button.
    await filterInput(page).fill("zzz-no-such-file");
    await expect(page.getByText("No matching files", { exact: true })).toBeVisible();
    await page.getByTestId("files-filter-clear").click();
    await expect(filterInput(page)).toHaveValue("");
    await expectExplorerEntryVisible(page, "guide.md");

    // Revealing a match leaves the filter and selects the file in the tree.
    await filterInput(page).fill("report");
    await filterMatch(page, "report.csv").click({ button: "right" });
    await page.getByRole("menuitem", { name: "Reveal in Files", exact: true }).click();
    await expect(filterInput(page)).toHaveValue("");
    await expect(
      page.locator('[data-testid^="file-explorer-row-"][aria-selected="true"]'),
    ).toContainText("report.csv");
  });

  // Kept separate so no prior Reveal warms the collapsed `data` folder cache.
  test("opens a matching folder in the tree", async ({ page }) => {
    const gate = await getOrInstallDaemonWebSocketGate(page);
    await gotoWorkspace(page, workspace.workspaceId);
    await openFileExplorer(page);

    await filterInput(page).fill("nested");
    await filterMatch(page, "nested").first().click();

    await expect(filterInput(page)).toHaveValue("");
    await expectExplorerEntryVisible(page, "report.csv");
    await expect(
      page.locator('[data-testid^="file-explorer-row-"][aria-selected="true"]'),
    ).toContainText("nested");
    // One walk down to the folder: its collapsed parent is listed once.
    const dataListings = gate
      .getClientRequests("file_explorer_request")
      .filter((request) => request.mode === "list" && request.path === "data");
    expect(dataListings).toHaveLength(1);
  });

  test("renames and deletes a match without leaving the filter", async ({ page }) => {
    await gotoWorkspace(page, workspace.workspaceId);
    await openFileExplorer(page);

    await filterInput(page).fill("guide");
    await filterMatch(page, "guide.md").click({ button: "right" });
    await page.getByRole("menuitem", { name: "Rename", exact: true }).click();
    const nameInput = page.getByTestId("file-explorer-name-input");
    await nameInput.fill("guide-v2.md");
    await nameInput.press("Enter");
    await expect(filterMatch(page, "guide-v2.md")).toBeVisible();

    page.once("dialog", (dialog) => void dialog.accept());
    await filterMatch(page, "guide-v2.md").click({ button: "right" });
    await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
    await expect(page.getByText("No matching files", { exact: true })).toBeVisible();
  });
});

test.describe("file explorer context actions", () => {
  let workspace: SeededWorkspace;

  test.beforeEach(async () => {
    workspace = await seedWorkspace({ repoPrefix: "file-explorer-context-actions-" });
  });

  test.afterEach(async () => {
    await workspace?.cleanup();
  });

  test("creates, renames, copies, and deletes entries through the file explorer", async ({
    context,
    page,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await gotoWorkspace(page, workspace.workspaceId);
    await openFileExplorer(page);

    const entry = (name: string) => fileExplorerEntry(page, name);
    const nameInput = page.getByTestId("file-explorer-name-input");

    await page.getByTestId("files-new-folder").click();
    await expect(nameInput).toBeVisible();
    await nameInput.press("Tab");
    await expect(nameInput).toBeHidden();

    await page.getByTestId("files-new-file").click();
    await nameInput.fill("README.md");
    await nameInput.press("Enter");
    await expect(page.getByText('"README.md" already exists', { exact: true })).toBeVisible();

    await rightClickExplorerEmptyArea(page);
    await expect(page.getByTestId("files-empty-area-new-file")).toBeVisible();
    await page.getByTestId("files-empty-area-new-folder").click();
    await nameInput.fill("folder");
    await nameInput.press("Enter");
    await expect(entry("folder")).toBeVisible();

    await entry("folder").click({ button: "right" });
    await page.getByText("New file", { exact: true }).click();
    await nameInput.fill("child.txt");
    await nameInput.press("Enter");
    await expect(entry("child.txt")).toBeVisible();

    await entry("folder").click({ button: "right" });
    await page.getByText("New folder", { exact: true }).click();
    await nameInput.fill("nested");
    await nameInput.press("Enter");
    await entry("nested").click({ button: "right" });
    await page.getByText("New folder", { exact: true }).click();
    await nameInput.fill("deep");
    await nameInput.press("Enter");
    await expect(entry("deep")).toBeVisible();

    await entry("folder").click({ button: "right" });
    await page.getByText("Collapse folder", { exact: true }).click();
    await expect(entry("child.txt")).toBeHidden();
    await expect(entry("nested")).toBeHidden();
    await expect(entry("deep")).toBeHidden();

    await entry("folder").click();
    await expect(entry("child.txt")).toBeVisible();
    await expect(entry("nested")).toBeVisible();
    await expect(entry("deep")).toBeHidden();
    await entry("nested").click();
    await expect(entry("deep")).toBeVisible();

    await page.getByTestId("files-new-file").click();
    await nameInput.fill("created.txt");
    await nameInput.press("Enter");
    await expect(entry("created.txt")).toBeVisible();
    await entry("created.txt").dblclick();
    expect(await page.evaluate(() => window.getSelection()?.toString() ?? "")).toBe("");

    const folderRow = entry("folder").locator(
      "xpath=ancestor::*[starts-with(@data-testid, 'file-explorer-row-')][1]",
    );
    const fileRow = entry("created.txt").locator(
      "xpath=ancestor::*[starts-with(@data-testid, 'file-explorer-row-')][1]",
    );

    await folderRow.click();
    await expect(folderRow).toHaveAttribute("aria-selected", "true");
    await expect(entry("child.txt")).toBeHidden();
    await folderRow.click();
    await expect(folderRow).toHaveAttribute("aria-selected", "true");
    await expect(entry("child.txt")).toBeVisible();

    await entry("folder").click({ button: "right" });
    await page.getByText("Rename", { exact: true }).click();
    await nameInput.fill("renamed-folder");
    await nameInput.press("Tab");
    await expect(entry("renamed-folder")).toBeVisible();
    await expect(entry("folder")).toBeHidden();
    await expect(entry("child.txt")).toBeVisible();
    const renamedFolderRow = entry("renamed-folder").locator(
      "xpath=ancestor::*[starts-with(@data-testid, 'file-explorer-row-')][1]",
    );
    await expect(renamedFolderRow).toHaveAttribute("aria-selected", "true");

    await entry("created.txt").click({ button: "right" });
    await expect(fileRow).toHaveAttribute("aria-selected", "true");
    await expect(renamedFolderRow).toHaveAttribute("aria-selected", "false");
    const menu = page.getByTestId(/file-explorer-row-\d+-context-menu$/);
    await expect(menu).toBeVisible();

    await page.getByText("Copy path", { exact: true }).click({ button: "right" });
    await expect(menu).toBeVisible();

    const backdrop = page.getByTestId(/file-explorer-row-\d+-context-menu-backdrop$/);
    await backdrop.click({ button: "right" });
    await expect(menu).toBeHidden();

    await entry("created.txt").click({ button: "right" });
    await page.getByText("Rename", { exact: true }).click();
    await expect(nameInput).toHaveValue("created.txt");
    await nameInput.press("Escape");
    await expect(entry("created.txt")).toBeVisible();

    await entry("created.txt").click({ button: "right" });
    await page.getByText("Rename", { exact: true }).click();
    await nameInput.fill("README.md");
    await nameInput.press("Enter");
    await expect(page.getByText('"README.md" already exists', { exact: true })).toBeVisible();
    await expect(entry("created.txt")).toBeVisible();

    await entry("created.txt").click({ button: "right" });
    await page.getByText("Rename", { exact: true }).click();
    await nameInput.fill("renamed.txt");
    await nameInput.press("Tab");
    await expect(entry("renamed.txt")).toBeVisible();
    await expect(entry("created.txt")).toBeHidden();

    await entry("renamed.txt").click({ button: "right" });
    await page.getByText("Copy relative path", { exact: true }).click();
    await expect.poll(() => readClipboardText(page)).toBe("renamed.txt");

    await entry("renamed.txt").click({ button: "right" });
    const cancelledConfirmation = new Promise<string>((resolve) => {
      page.once("dialog", async (dialog) => {
        const message = dialog.message();
        await dialog.dismiss();
        resolve(message);
      });
    });
    await page.getByText("Delete", { exact: true }).click();
    expect(await cancelledConfirmation).toContain("renamed.txt");
    await expect(entry("renamed.txt")).toBeVisible();

    await entry("renamed.txt").click({ button: "right" });
    const confirmation = new Promise<string>((resolve) => {
      page.once("dialog", async (dialog) => {
        const message = dialog.message();
        await dialog.accept();
        resolve(message);
      });
    });
    await page.getByText("Delete", { exact: true }).click();
    expect(await confirmation).toContain("renamed.txt");
    await expect(entry("renamed.txt")).toBeHidden();

    await entry("renamed-folder").click({ button: "right" });
    const folderConfirmation = new Promise<string>((resolve) => {
      page.once("dialog", async (dialog) => {
        const message = dialog.message();
        await dialog.accept();
        resolve(message);
      });
    });
    await page.getByText("Delete", { exact: true }).click();
    expect(await folderConfirmation).toContain("renamed-folder");
    await expect(entry("renamed-folder")).toBeHidden();
    await expect(entry("child.txt")).toBeHidden();
  });

  test("duplicates files and folders with collision-free names", async ({ page }) => {
    const sourceFilePath = path.join(workspace.repoPath, "duplicate-source.txt");
    const sourceFolderPath = path.join(workspace.repoPath, "duplicate-folder");
    await writeFile(sourceFilePath, "duplicate contents", "utf8");
    await mkdir(sourceFolderPath);
    await writeFile(path.join(sourceFolderPath, "nested.txt"), "nested contents", "utf8");

    try {
      await gotoWorkspace(page, workspace.workspaceId);
      await openFileExplorer(page);

      const entry = (name: string) => fileExplorerEntry(page, name);

      await entry("duplicate-source.txt").click({ button: "right" });
      await page.getByTestId(/file-explorer-row-\d+-duplicate$/).click();
      await expect(entry("duplicate-source copy.txt")).toBeVisible();
      await expect
        .poll(() => readFile(path.join(workspace.repoPath, "duplicate-source copy.txt"), "utf8"))
        .toBe("duplicate contents");

      await entry("duplicate-source.txt").click({ button: "right" });
      await page.getByTestId(/file-explorer-row-\d+-duplicate$/).click();
      await expect(entry("duplicate-source copy 2.txt")).toBeVisible();

      await entry("duplicate-folder").click({ button: "right" });
      await page.getByTestId(/file-explorer-row-\d+-duplicate$/).click();
      await expect(entry("duplicate-folder copy")).toBeVisible();
      await expect
        .poll(() =>
          readFile(path.join(workspace.repoPath, "duplicate-folder copy", "nested.txt"), "utf8"),
        )
        .toBe("nested contents");
    } finally {
      await Promise.all([
        rm(sourceFilePath, { force: true }),
        rm(path.join(workspace.repoPath, "duplicate-source copy.txt"), { force: true }),
        rm(path.join(workspace.repoPath, "duplicate-source copy 2.txt"), { force: true }),
        rm(sourceFolderPath, { recursive: true, force: true }),
        rm(path.join(workspace.repoPath, "duplicate-folder copy"), {
          recursive: true,
          force: true,
        }),
      ]);
    }
  });

  test("shows an actionable error when the connection drops during creation", async ({ page }) => {
    const disconnect = await disconnectNextContextAction(page);
    await gotoWorkspace(page, workspace.workspaceId);
    await openFileExplorer(page);

    await page.getByTestId("files-new-file").click();
    const nameInput = page.getByTestId("file-explorer-name-input");
    await nameInput.fill("disconnected.txt");
    await nameInput.press("Enter");
    await disconnect.wait();

    await expect(page.getByText(/Context action connection failed/i)).toBeVisible({
      timeout: 30_000,
    });
    await expect(fileExplorerTree(page).getByText("disconnected.txt", { exact: true })).toHaveCount(
      0,
    );
  });

  test("keeps an entry visible when deletion fails", async ({ page }) => {
    await failNextDeleteRequest(page);
    await gotoWorkspace(page, workspace.workspaceId);
    await openFileExplorer(page);

    const readme = fileExplorerTree(page).getByText("README.md", { exact: true });
    await readme.click({ button: "right" });
    const confirmation = new Promise<void>((resolve) => {
      page.once("dialog", async (dialog) => {
        await dialog.accept();
        resolve();
      });
    });
    await page.getByText("Delete", { exact: true }).click();
    await confirmation;

    await expect(page.getByText("Injected delete failure", { exact: true })).toBeVisible();
    await expect(readme).toBeVisible();
  });

  test("hides unsupported file operations and revert actions", async ({ page }) => {
    await hideContextActionCapabilities(page);
    await writeFile(path.join(workspace.repoPath, "README.md"), "# Changed while unsupported\n");
    await gotoWorkspace(page, workspace.workspaceId);
    await openFileExplorer(page);

    await expect(page.getByTestId("files-new-file")).toHaveCount(0);
    await expect(page.getByTestId("files-new-folder")).toHaveCount(0);
    await fileExplorerTree(page).getByText("README.md", { exact: true }).click({ button: "right" });
    const filesMenu = page.getByTestId(/file-explorer-row-\d+-context-menu$/);
    await expect(filesMenu.getByText("Rename", { exact: true })).toHaveCount(0);
    await expect(filesMenu.getByText("Duplicate", { exact: true })).toHaveCount(0);
    await expect(filesMenu.getByText("Delete", { exact: true })).toHaveCount(0);
    await page.keyboard.press("Escape");

    await openChangesPanel(page);
    await expect(page.getByTestId("diff-file-0")).toBeVisible({ timeout: 30_000 });
    await page.getByTestId("diff-file-0-toggle").click({ button: "right" });
    await expect(page.getByTestId("diff-file-0-duplicate")).toHaveCount(0);
    await expect(page.getByTestId("diff-file-0-revert")).toHaveCount(0);
  });

  test("downloads a file over direct TCP with its original filename and bytes", async ({
    page,
  }, testInfo) => {
    const fileName = "rapport données.bin";
    const source = Buffer.from([0, 1, 2, 127, 128, 255, 10]);
    await writeFile(path.join(workspace.workspaceDirectory, fileName), source);
    await gotoWorkspace(page, workspace.workspaceId);
    await openFileExplorer(page);

    const daemonRequest = page.waitForRequest("**/api/files/download?*");
    const downloaded = await downloadFileFromExplorer(page, fileName);
    const requestUrl = new URL((await daemonRequest).url());
    expect(requestUrl.port).toBe(getE2EDaemonPort());
    expect(requestUrl.searchParams.get("token")).toBeTruthy();
    expect(new URL(downloaded.url()).protocol).toBe("blob:");
    expect(downloaded.suggestedFilename()).toBe(fileName);
    const savedFile = testInfo.outputPath(fileName);
    await downloaded.saveAs(savedFile);
    expect(await downloaded.failure()).toBeNull();
    expect(await readFile(savedFile)).toEqual(source);
  });

  test("keeps the app open and shows the error when the host rejects a download", async ({
    page,
  }, testInfo) => {
    const fileName = "removed-during-download.bin";
    const filePath = path.join(workspace.workspaceDirectory, fileName);
    const source = Buffer.from([0, 1, 2, 255]);
    await writeFile(filePath, source);
    await gotoWorkspace(page, workspace.workspaceId);
    await openFileExplorer(page);
    const workspaceUrl = page.url();

    // The file disappears after the token is issued, so the real daemon answers 404.
    await page.route(
      "**/api/files/download?*",
      async (route) => {
        await rm(filePath);
        await route.continue();
      },
      { times: 1 },
    );
    await fileExplorerTree(page).getByText(fileName, { exact: true }).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Download", exact: true }).click();

    await expect(
      page.getByText("Failed to download file (HTTP 404).", { exact: true }),
    ).toBeVisible();
    expect(page.url()).toBe(workspaceUrl);

    await writeFile(filePath, source);
    const downloaded = await downloadFileFromExplorer(page, fileName);
    const savedFile = testInfo.outputPath(fileName);
    await downloaded.saveAs(savedFile);
    expect(await readFile(savedFile)).toEqual(source);
    expect(page.url()).toBe(workspaceUrl);
  });

  test("downloads an unsupported binary from its preview with original filename and bytes", async ({
    page,
  }, testInfo) => {
    const fileName = "rapport données.bin";
    const source = Buffer.from([0, 1, 2, 127, 128, 255, 10]);
    await writeFile(path.join(workspace.workspaceDirectory, fileName), source);
    await gotoWorkspace(page, workspace.workspaceId);
    await openFileExplorer(page);
    await openFileFromExplorer(page, fileName);

    const downloaded = await downloadFileFromPreview(page);
    expect(downloaded.suggestedFilename()).toBe(fileName);
    const savedFile = testInfo.outputPath(fileName);
    await downloaded.saveAs(savedFile);
    expect(await downloaded.failure()).toBeNull();
    expect(await readFile(savedFile)).toEqual(source);
  });
});
