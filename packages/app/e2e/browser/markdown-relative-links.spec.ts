import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test, type Page } from "../support/fixtures";
import type { WithWorkspace } from "../support/helpers/with-workspace";
import {
  expandFolder,
  openFileExplorer,
  openFileFromExplorer,
} from "../support/helpers/file-explorer";

interface OpenNestedGuideInput {
  page: Page;
  withWorkspace: WithWorkspace;
  /** The Markdown of `docs/guide.md`. */
  guide: string;
}

/** Opens `docs/guide.md`, which links to `guide/details.md` next to it, from the explorer. */
async function openNestedGuide({
  page,
  withWorkspace,
  guide,
}: OpenNestedGuideInput): Promise<void> {
  const workspace = await withWorkspace({ prefix: "markdown-relative-links-" });
  await mkdir(path.join(workspace.repoPath, "docs/guide"), { recursive: true });
  await writeFile(path.join(workspace.repoPath, "docs/guide.md"), guide);
  await writeFile(
    path.join(workspace.repoPath, "docs/guide/details.md"),
    "# Nested details destination\n",
  );
  await workspace.navigateTo();
  await openFileExplorer(page);
  await expandFolder(page, "docs");
  await openFileFromExplorer(page, "guide.md");
}

async function expectDetailsOpened(page: Page): Promise<void> {
  await expect(
    page
      .getByTestId("markdown-preview-frame")
      .getByText("Nested details destination", { exact: true }),
  ).toBeVisible();
}

test("Markdown preview resolves a relative link from the document directory", async ({
  page,
  withWorkspace,
}) => {
  await openNestedGuide({
    page,
    withWorkspace,
    guide: "# Guide\n\n[Details](guide/details.md)\n",
  });
  // Preview edits this file: a click places the caret, and Ctrl/Cmd+click follows the link.
  const editor = page.getByTestId("markdown-editor").filter({ visible: true });
  await editor
    .getByRole("link", { name: "Details", exact: true })
    .click({ modifiers: ["ControlOrMeta"] });
  await expectDetailsOpened(page);
});

test("Read-only Markdown preview follows a relative link on a click", async ({
  page,
  withWorkspace,
}) => {
  // HTML keeps Preview read-only.
  await openNestedGuide({
    page,
    withWorkspace,
    guide: "# Guide\n\n<div>Logo</div>\n\n[Details](guide/details.md)\n",
  });
  await expect(
    page.getByTestId("file-panel-bar").filter({ visible: true }).getByTestId("file-read-only"),
  ).toHaveText("Read-only");
  await page
    .getByTestId("markdown-preview-frame")
    .getByRole("link", { name: "Details", exact: true })
    .click();
  await expectDetailsOpened(page);
});
