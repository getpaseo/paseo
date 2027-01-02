import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test, type Page } from "../support/fixtures";
import {
  expandFolder,
  openFileExplorer,
  openFileFromExplorer,
} from "../support/helpers/file-explorer";

async function openNestedGuide(page: Page): Promise<void> {
  await openFileExplorer(page);
  await expandFolder(page, "docs");
  await openFileFromExplorer(page, "guide.md");
}

async function followPreviewLink(page: Page, name: string): Promise<void> {
  await page.getByTestId("markdown-preview-frame").getByRole("link", { name, exact: true }).click();
}

function fillerSection(count: number): string {
  return Array.from(
    { length: count },
    (_, index) => `Introductory section paragraph ${index + 1} with enough content to scroll.`,
  ).join("\n\n");
}

test("Markdown preview scrolls TOC heading links and resolves relative file links", async ({
  page,
  withWorkspace,
}) => {
  const workspace = await withWorkspace({ prefix: "markdown-relative-links-" });
  await mkdir(path.join(workspace.repoPath, "docs/guide"), { recursive: true });
  await writeFile(
    path.join(workspace.repoPath, "docs/guide.md"),
    [
      "# Guide",
      "",
      "- [오류 처리](#6-오류-처리)",
      "",
      fillerSection(40),
      "",
      "## 6. 오류 처리",
      "",
      "Error handling notes.",
      "",
      "[Details](guide/details.md#section)",
      "",
      fillerSection(12),
    ].join("\n"),
  );
  await writeFile(
    path.join(workspace.repoPath, "docs/guide/details.md"),
    "# Nested details destination\n",
  );
  await workspace.navigateTo();

  await openNestedGuide(page);
  const preview = page.getByTestId("markdown-preview-frame");

  await test.step("scrolls to a same-document heading from a TOC link", async () => {
    const errorHeading = preview.getByRole("heading", { name: "6. 오류 처리", exact: true });
    await expect(errorHeading).not.toBeInViewport();

    await followPreviewLink(page, "오류 처리");

    await expect(errorHeading).toBeInViewport();
  });

  await test.step("opens a relative file link with a fragment from the document directory", async () => {
    await followPreviewLink(page, "Details");

    await expect(preview.getByText("Nested details destination", { exact: true })).toBeVisible();
  });
});
