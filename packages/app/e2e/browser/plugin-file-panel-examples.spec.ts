import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Frame } from "@playwright/test";
import { expect, test, type Page } from "../support/fixtures";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import {
  expectFileTabOpen,
  openFileExplorer,
  openFileFromExplorer,
} from "../support/helpers/file-explorer";
import { gotoWorkspace } from "../support/helpers/launcher";
import { approveClientPluginsInUi } from "../support/helpers/plugin-execution-approval";
import { copyPluginExample, withInstalledPreparedPlugins } from "../support/helpers/plugin-fixture";
import { seedWorkspace } from "../support/helpers/seed-client";

// Full Chromium includes the PDF viewer; the default headless shell does not.
test.use({ channel: "chromium" });

const WIDE = { width: 1280, height: 900 };
const COMPACT = { width: 390, height: 844 };

function samplePdf() {
  const stream = "BT /F1 24 Tf 72 720 Td (Paseo PDF panel example) Tj ET";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ];
  let pdf = "%PDF-1.4\n%\u0000\u00ff\n";
  const offsets = objects.map((object, index) => {
    const offset = Buffer.byteLength(pdf);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 6\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}`;
  pdf += `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return pdf;
}

async function openFile(page: Page, name: string) {
  await openFileFromExplorer(page, name);
  await expectFileTabOpen(page, name);
}

/** Verifies `ready` at compact width and returns to wide. */
async function checkWideAndCompact(page: Page, ready: () => Promise<void>) {
  await ready();
  // The shell survives the breakpoint, so the previous layout's copy can still be on screen right
  // after a resize. Check `ready` only once the shell reports the new layout.
  await page.setViewportSize(COMPACT);
  await expect(page.getByTestId("compact-shell")).toBeVisible();
  await ready();
  await page.setViewportSize(WIDE);
  await expect(page.getByTestId("wide-shell")).toBeVisible();
  await ready();
}

/** Turns on vim keybindings without discarding settings the test writes later. */
async function enableVimKeybindings(page: Page) {
  await page.addInitScript(() => {
    const key = "@paseo:app-settings";
    const settings = JSON.parse(localStorage.getItem(key) ?? "{}");
    localStorage.setItem(key, JSON.stringify({ ...settings, vimKeybindings: true }));
  });
}

async function chooseRichMarkdown(page: Page) {
  await page.getByRole("radio", { name: "Rich Markdown — markdown-panel", exact: true }).click();
  await page.getByRole("checkbox", { name: "Don't ask me again", exact: true }).click();
  await page.getByRole("button", { name: "Use", exact: true }).click();
}

async function replaceMarkdown(page: Page, text: string) {
  await page.getByRole("textbox", { name: "Rich Markdown editor", exact: true }).fill(text);
}

async function openWithFromTabMenu(page: Page, name: string, option: string) {
  await page.getByTestId(`workspace-tab-file_${name}`).first().click({ button: "right" });
  await page.getByRole("menuitem", { name: "Open with…" }).hover();
  await page.getByRole("menuitem", { name: option }).click();
}

async function selectFileView(page: Page, view: "Preview" | "Source") {
  const option = page
    .getByTestId("file-preview-mode")
    .filter({ visible: true })
    .getByRole("button", { name: view, exact: true });
  await option.click();
  await expect(option).toHaveAttribute("aria-selected", "true");
}

/** The browser's PDF viewer in the mounted frame; a remounted pane leaves old frames detached. */
async function pdfViewer(page: Page): Promise<Frame> {
  const viewerUrl = /^chrome-extension:\/\/[^/]+\/index\.html$/;
  const find = () =>
    page.frames().find((frame) => !frame.isDetached() && viewerUrl.test(frame.url())) ?? null;
  await expect.poll(() => find() !== null).toBe(true);
  return find()!;
}

async function expectPdfViewerReady(page: Page) {
  // A narrow viewer collapses its toolbar to Print and More actions.
  const viewer = await pdfViewer(page);
  await expect(viewer.getByRole("button", { name: "Print", exact: true })).toBeEnabled();
}

async function expectMarkdownEditor(page: Page, text: string) {
  const editor = page.getByRole("textbox", { name: "Rich Markdown editor", exact: true });
  await expect(editor).toBeVisible();
  await expect(editor).toContainText(text);
  await expect(editor).toBeInViewport({ ratio: 1 });
}

async function expectFileText(filePath: string, expected: string) {
  await expect.poll(() => readFile(filePath, "utf8")).toBe(expected);
}

async function expectPdfDocumentPreview(page: Page) {
  await expect(page.getByTitle("Document preview", { exact: true })).toHaveAttribute(
    "src",
    /^blob:/,
  );
  await expect(page.getByTitle("Document preview", { exact: true })).not.toHaveAttribute("sandbox");
  const documentUrl = await page
    .getByTitle("Document preview", { exact: true })
    .getAttribute("src");
  const mimeType = await page.evaluate(async (url) => {
    const response = await fetch(url!);
    const blob = await response.blob();
    return blob.type;
  }, documentUrl);
  expect(mimeType).toBe("application/pdf");
  await expectPdfViewerReady(page);
  await expect(
    (await pdfViewer(page)).getByRole("textbox", { name: "Page number", exact: true }),
  ).toHaveValue("1");
  await checkWideAndCompact(page, async () => {
    await expect(page.getByTitle("Document preview", { exact: true })).toBeInViewport();
    await expectPdfViewerReady(page);
  });
}

async function expectRichMarkdownPickerAndSave(
  page: Page,
  gate: Awaited<ReturnType<typeof installDaemonWebSocketGate>>,
  repoPath: string,
) {
  await openFile(page, "notes.md");
  await expect(page.getByRole("radio", { name: "Markdown — Paseo", exact: true })).toBeChecked();
  await expect(
    page.getByRole("radio", { name: "Rich Markdown — markdown-panel", exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("radio")).toHaveCount(2);
  await checkWideAndCompact(page, async () => {
    // The previous layout's picker animates out (the sheet slides down, the dialog fades), so
    // both pickers are mounted for a moment after a resize.
    await expect(page.getByRole("button", { name: "Use", exact: true })).toHaveCount(1);
    await expect(page.getByRole("button", { name: "Use", exact: true })).toBeInViewport({
      ratio: 1,
    });
  });

  await chooseRichMarkdown(page);
  await expect(page.getByRole("textbox", { name: "Rich Markdown editor" })).toContainText(
    "Markdown panel example",
  );

  gate.holdNextClientRequest("fs.file.write.request");
  await replaceMarkdown(page, "# Edited by Rich Markdown\n\nSaved by the panel.\n");
  await gate.waitForHeldClientRequest();
  await expect(page.getByTestId("workspace-tab-modified-file_notes.md")).toBeVisible();
  gate.releaseHeldClientRequest();
  await expectFileText(
    path.join(repoPath, "notes.md"),
    "# Edited by Rich Markdown\n\nSaved by the panel.\n",
  );
  await expect(page.getByTestId("workspace-tab-modified-file_notes.md")).toBeHidden();
  await checkWideAndCompact(page, async () => {
    await expectMarkdownEditor(page, "Edited by Rich Markdown");
  });

  await page.getByRole("button", { name: "Rich Markdown Preview", exact: true }).click();
  await page.reload();
  await expect(page.getByRole("heading", { name: "Edited by Rich Markdown" })).toBeVisible();

  await page.getByRole("button", { name: "Rich Markdown Source", exact: true }).click();
  await page.reload();
  await expectMarkdownEditor(page, "Edited by Rich Markdown");
}

async function runDirectoryExamplesJourney(page: Page) {
  const workspace = await seedWorkspace({
    repoPrefix: "file-panel-examples-",
    repo: {
      files: [
        {
          path: "notes.md",
          content: "# Markdown panel example\n\nEdit **Markdown** through Paseo.\n",
        },
        { path: "second.md", content: "# Remembered panel\n" },
        { path: "report.pdf", content: samplePdf() },
      ],
    },
  });
  try {
    await enableVimKeybindings(page);
    await page.setViewportSize(WIDE);
    const gate = await installDaemonWebSocketGate(page);
    await gotoWorkspace(page, workspace.workspaceId);
    await approveClientPluginsInUi(page, ["pdf-panel", "markdown-panel"]);
    await openFileExplorer(page);

    await test.step("mounts the PDF frame across wide and compact viewports", async () => {
      await openFile(page, "report.pdf");
      await expectPdfDocumentPreview(page);
    });

    await test.step("picks Rich Markdown, saves through the file handle, and remembers view across reload", async () => {
      await expectRichMarkdownPickerAndSave(page, gate, workspace.repoPath);
    });

    await test.step("switches between built-in Source and Rich Markdown, handles conflicts, and remembers association", async () => {
      // "Open with…" switches to Paseo's Markdown panel; its Source view is the editor, with the
      // cursor and vim mode in the panel's toolbar.
      await openWithFromTabMenu(page, "notes.md", "Markdown — Paseo");
      await expect(page.getByRole("heading", { name: "Edited by Rich Markdown" })).toBeVisible();
      await selectFileView(page, "Source");
      const source = page.getByTestId("file-source-editor").filter({ visible: true });
      await expect(source.locator(".cm-content")).toContainText("Edited by Rich Markdown");
      await source.locator(".cm-line").nth(2).click();
      const bar = page.getByTestId("file-panel-bar").filter({ visible: true });
      await expect(bar.getByText("NORMAL", { exact: true })).toBeVisible();
      await expect(bar.getByText(/^Ln 3, Col \d+$/)).toBeVisible();

      await openWithFromTabMenu(page, "notes.md", "Rich Markdown — markdown-panel");
      await writeFile(path.join(workspace.repoPath, "notes.md"), "# External update\n");
      await expect(page.getByRole("textbox", { name: "Rich Markdown editor" })).toHaveText(
        "# External update",
      );
      await replaceMarkdown(page, "# Local edit\n");
      await writeFile(path.join(workspace.repoPath, "notes.md"), "# Conflicting external edit\n");
      await expect(page.getByTestId("rich-markdown-conflict")).toBeVisible();
      await page.getByRole("button", { name: "Overwrite", exact: true }).click();
      await expectFileText(path.join(workspace.repoPath, "notes.md"), "# Local edit\n");

      await openFile(page, "second.md");
      await expect(page.getByRole("textbox", { name: "Rich Markdown editor" })).toContainText(
        "Remembered panel",
      );
      await expect(page.getByText("Open .md files with", { exact: true })).toBeHidden();
      await page.setViewportSize(COMPACT);
      await expectMarkdownEditor(page, "Remembered panel");
    });
  } finally {
    await workspace.cleanup();
  }
}

test("directory examples mount the PDF frame and write Markdown through the file handle", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const pdf = await copyPluginExample("pdf-panel");
  const markdown = await copyPluginExample("markdown-panel");
  try {
    execFileSync(
      process.platform === "win32" ? "npm.cmd" : "npm",
      ["install", "--ignore-scripts", "--no-audit", "--no-fund"],
      { cwd: markdown.directory, stdio: "pipe" },
    );
    await withInstalledPreparedPlugins(
      [
        { id: "pdf-panel", directory: pdf.directory },
        { id: "markdown-panel", directory: markdown.directory },
      ],
      () => runDirectoryExamplesJourney(page),
    );
  } finally {
    await pdf.cleanup();
    await markdown.cleanup();
  }
});
