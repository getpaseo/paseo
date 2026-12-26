import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, type Download, type Locator, type Page } from "@playwright/test";
import { visibleComposerLocator } from "./composer";
import type { WithWorkspace } from "./with-workspace";
import { openFilesPanel } from "./workspace-tabs";

export const RED_PIXEL = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZQmcAAAAASUVORK5CYII=",
  "base64",
);

export function fileExplorerTree(page: Page) {
  return page.getByTestId("file-explorer-tree-scroll");
}

export function fileExplorerEntry(page: Page, name: string) {
  return fileExplorerTree(page).getByText(name, { exact: true }).first();
}

export async function openFileExplorer(page: Page): Promise<void> {
  await openFilesPanel(page);
  await expect(fileExplorerTree(page)).toBeVisible({ timeout: 30_000 });
}

export async function expandFolder(page: Page, folderName: string): Promise<void> {
  await fileExplorerEntry(page, folderName).click();
}

export async function collapseFolder(page: Page, folderName: string): Promise<void> {
  await fileExplorerEntry(page, folderName).click();
}

export async function openFileFromExplorer(page: Page, fileName: string): Promise<void> {
  await fileExplorerEntry(page, fileName).click();
}

export async function expectExplorerEntryVisible(page: Page, name: string): Promise<void> {
  await expect(fileExplorerEntry(page, name)).toBeVisible({ timeout: 30_000 });
}

export async function expectExplorerEntryHidden(page: Page, name: string): Promise<void> {
  await expect(fileExplorerEntry(page, name)).toBeHidden({ timeout: 30_000 });
}

export async function expectFileTabOpen(page: Page, filePath: string): Promise<void> {
  await expect(page.getByTestId(`workspace-tab-file_${filePath}`).first()).toBeVisible({
    timeout: 30_000,
  });
}

export function visibleFilePane(page: Page) {
  return page.getByTestId("workspace-file-pane").filter({ visible: true });
}

export function visibleFileEditor(page: Page) {
  return page.getByTestId("file-source-editor").filter({ visible: true }).locator(".cm-content");
}

export async function replaceFileEditorText(page: Page, content: string): Promise<void> {
  await visibleFileEditor(page).fill(content);
}

export async function openWorkspaceFile(page: Page, filePath: string): Promise<void> {
  await openFileExplorer(page);
  await openFileFromExplorer(page, filePath);
  await expectFileTabOpen(page, filePath);
}

export async function selectFileView(page: Page, view: "Preview" | "Source"): Promise<void> {
  const option = page.getByTestId("file-panel-bar").getByRole("button", {
    name: view,
    exact: true,
  });
  await option.click();
  await expect(option).toHaveAttribute("aria-selected", "true");
}

export async function expectFileText(filePath: string, expected: string): Promise<void> {
  await expect.poll(() => readFile(filePath, "utf8")).toBe(expected);
}

export async function openTrackedFile(
  page: Page,
  withWorkspace: WithWorkspace,
  input: { prefix: string; relativePath: string; content: string | Uint8Array },
): Promise<string> {
  const workspace = await withWorkspace({ prefix: input.prefix });
  const filePath = path.join(workspace.repoPath, input.relativePath);
  if (typeof input.content === "string") {
    await writeFile(filePath, input.content, "utf8");
  } else {
    await writeFile(filePath, input.content);
  }
  await workspace.navigateTo();
  await openWorkspaceFile(page, input.relativePath);
  return filePath;
}

export async function downloadFileFromExplorer(page: Page, fileName: string): Promise<Download> {
  await fileExplorerEntry(page, fileName).click({ button: "right" });
  const downloaded = page.waitForEvent("download");
  await page.getByRole("menuitem", { name: "Download", exact: true }).click();
  return downloaded;
}

export async function downloadFileFromPreview(page: Page): Promise<Download> {
  await expect(page.getByText("Binary preview unavailable", { exact: true })).toBeVisible();
  const button = page.getByRole("button", { name: "Download", exact: true });
  await expect(button).toBeVisible();
  const downloaded = page.waitForEvent("download");
  await button.click();
  return downloaded;
}

async function startWorkspaceFileDrag(
  page: Page,
  source: Locator,
  expectedPreview?: string,
): Promise<void> {
  await expect(source).toBeVisible({ timeout: 30_000 });
  const box = await source.boundingBox();
  if (!box) {
    throw new Error("Workspace file drag source has no bounding box");
  }
  const startX = box.x + box.width / 2;
  const startY = box.y + box.height / 2;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX - 12, startY);
  if (expectedPreview) {
    await expect(page.getByTestId("workspace-file-drag-preview")).toContainText(expectedPreview);
  }
}

async function cancelWorkspaceFileDrag(page: Page): Promise<void> {
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("workspace-file-drag-preview")).toHaveCount(0);
  await page.mouse.up();
}

export async function dragWorkspaceFileToComposer(
  page: Page,
  source: Locator,
  options?: { cancelWithEscape?: boolean; expectedPreview?: string },
): Promise<void> {
  const composer = visibleComposerLocator(page);
  await expect(composer).toBeVisible({ timeout: 30_000 });
  const targetBox = await composer.boundingBox();
  if (!targetBox) {
    throw new Error("Workspace file drag requires visible composer target");
  }

  await startWorkspaceFileDrag(page, source, options?.expectedPreview);
  await page.mouse.move(targetBox.x + targetBox.width / 2, targetBox.y + targetBox.height / 2, {
    steps: 12,
  });

  if (options?.cancelWithEscape) {
    await cancelWorkspaceFileDrag(page);
    return;
  }

  await page.mouse.up();
  await expect(page.getByTestId("workspace-file-drag-preview")).toHaveCount(0);
}

export async function expectWorkspaceFileDraggable(
  page: Page,
  source: Locator,
  expectedPreview: string,
): Promise<void> {
  await startWorkspaceFileDrag(page, source, expectedPreview);
  await cancelWorkspaceFileDrag(page);
}
