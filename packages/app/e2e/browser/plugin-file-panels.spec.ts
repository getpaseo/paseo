import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Frame } from "@playwright/test";
import { expect, test, type Page } from "../support/fixtures";
import { openSettings } from "../support/helpers/app";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import {
  expectFileTabOpen,
  openFileExplorer,
  openFileFromExplorer,
} from "../support/helpers/file-explorer";
import { gotoWorkspace } from "../support/helpers/launcher";
import { approveClientPluginsInUi } from "../support/helpers/plugin-execution-approval";
import {
  copyPluginExample,
  withInstalledDirectoryPlugins,
  withInstalledPreparedPlugins,
} from "../support/helpers/plugin-fixture";
import { seedWorkspace } from "../support/helpers/seed-client";
import { openSettingsSection } from "../support/helpers/settings";

// Full Chromium includes the PDF viewer; the default headless shell does not.
test.use({ channel: "chromium" });

const WIDE = { width: 1280, height: 900 };
const COMPACT = { width: 390, height: 844 };

const FILE_PANEL_PLUGIN_ID = "file-panel-e2e";
const PDF = Buffer.from("%PDF-1.4\n%\x00\xff\n1 0 obj<</Type/Catalog>>endobj\n%%EOF", "binary");
const FILE_PANEL_SOURCE = `import React, { useEffect, useState } from "react";
import { Text, View, Pressable } from "react-native";
import {
  PluginFileConflictError,
  useFileBytes,
  useFileUrl,
  usePaseo,
  useWorkspace,
} from "@getpaseo/plugin/client";
import { useQueryClient } from "@tanstack/react-query";
import { DocumentFrame, Loading } from "@getpaseo/plugin/client/ui";
function FileDetailsScreen({ params }) {
  return <View><Text>File screen: {params.file}</Text></View>;
}
function Pdf({ file, workspaceId, openScreen }) {
  usePaseo();
  useQueryClient();
  const workspace = useWorkspace(workspaceId, value => ({ id: value.id }));
  const bytes = useFileBytes(file);
  const url = useFileUrl(file);
  const [urlBytes, setUrlBytes] = useState(-1);
  const href = url.status === "ready" ? url.url : null;
  useEffect(() => {
    if (href) fetch(href).then(response => response.arrayBuffer()).then(body => setUrlBytes(body.byteLength));
  }, [href]);
  if (bytes.status !== "ready" || !href) return <Loading />;
  return <View style={{ flex: 1 }}>
    <Text>PDF plugin: {file.name}</Text>
    <Text>Path {file.path}</Text>
    <Text>Bytes {bytes.bytes.length}; URL bytes {urlBytes}</Text>
    <Text>Workspace {workspace?.id}</Text>
    <Pressable accessibilityRole="button" onPress={() => openScreen({ screenId: "details", params: { file: file.name } })}>
      <Text>Open screen from file panel</Text>
    </Pressable>
    <DocumentFrame url={href} testID="plugin-pdf-frame" />
  </View>;
}
// Reads once and writes on demand, so a change on disk since that read rejects the write.
function Markdown({ file, tab }) {
  const [text, setText] = useState(null);
  const [status, setStatus] = useState("");
  useEffect(() => { file.readText().then(setText); }, [file]);
  const save = (next) => {
    tab.setModified(true);
    file.writeText(next).then(
      () => { tab.setModified(false); setText(next); },
      (error) => setStatus(error instanceof PluginFileConflictError ? "Write rejected: changed on disk" : String(error)),
    );
  };
  if (text === null) return <Loading />;
  return <View>
    <Text>Plugin Markdown: {text}</Text>
    <Pressable accessibilityRole="button" onPress={() => save("# Saved by plugin\\n")}>
      <Text>Edit Markdown through plugin</Text>
    </Pressable>
    <Text>{status}</Text>
  </View>;
}
export default function contribute(client) {
  client.addScreen({ id: "details", title: "File details", Component: FileDetailsScreen });
  client.addFilePanel({ id: "pdf", title: "PDF", icon: "FileText",
    files: { extensions: ["pdf", "txt"] }, Component: Pdf });
  client.addFilePanel({ id: "markdown", title: "Plugin Markdown", icon: "FileText",
    files: { extensions: ["md"] }, Component: Markdown });
  return () => {};
}`;

const MARKDOWN_PANEL_PLUGIN_ID = "file-panel-picker-e2e";
const MARKDOWN_PANEL_ID = `plugin:${MARKDOWN_PANEL_PLUGIN_ID}/rich-markdown`;
const BUILTIN_MARKDOWN_OPTION = "Markdown — Paseo";
const PLUGIN_MARKDOWN_OPTION = `Rich Markdown — ${MARKDOWN_PANEL_PLUGIN_ID}`;
const ASK_EVERY_TIME = "Ask every time";
const SOURCE_OPTION = "Source — Paseo";

const MARKDOWN_PICKER_SOURCE = `import React from "react";
import { Text, View } from "react-native";
function RichMarkdown({ file }) {
  return <View><Text>Rich Markdown plugin: {file.name}</Text></View>;
}
export default function contribute(client) {
  client.addFilePanel({ id: "rich-markdown", title: "Rich Markdown", icon: "FileType",
    files: { extensions: ["md"] }, Component: RichMarkdown });
  return () => {};
}`;

async function openWorkspaceFile(page: Page, name: string) {
  await openFileFromExplorer(page, name);
  await expectFileTabOpen(page, name);
}

async function openWithFromTabMenu(page: Page, name: string, option: string) {
  await page.getByTestId(`workspace-tab-file_${name}`).first().click({ button: "right" });
  await page.getByRole("menuitem", { name: "Open with…" }).hover();
  await page.getByRole("menuitem", { name: option }).click();
}

function viewControl(page: Page) {
  return page.getByTestId("file-preview-mode").filter({ visible: true });
}

async function selectFileView(page: Page, view: "Preview" | "Source") {
  const option = viewControl(page).getByRole("button", { name: view, exact: true });
  await option.click();
  await expect(option).toHaveAttribute("aria-selected", "true");
}

function filePanelPicker(page: Page) {
  return page.getByText("Open .md files with", { exact: true });
}

async function expectBuiltinMarkdown(page: Page, heading: string): Promise<void> {
  await expect(page.getByRole("heading", { name: heading, exact: true })).toBeVisible();
}

async function expectPluginMarkdown(page: Page, name: string): Promise<void> {
  await expect(page.getByText(`Rich Markdown plugin: ${name}`, { exact: true })).toBeVisible();
}

async function storedFilePanelAssociations(page: Page): Promise<unknown> {
  return page.evaluate(() => {
    const settings = JSON.parse(localStorage.getItem("@paseo:app-settings") ?? "{}");
    return settings.filePanelAssociations ?? {};
  });
}

async function choosePanel(page: Page, option: string, options: { remember: boolean }) {
  await page.getByRole("radio", { name: option, exact: true }).click();
  if (options.remember) {
    await page.getByRole("checkbox", { name: "Don't ask me again", exact: true }).click();
  }
  await page.getByRole("button", { name: "Use", exact: true }).click();
  await expect(filePanelPicker(page)).toBeHidden();
}

async function expectNoOpenWith(page: Page, name: string) {
  await page.getByTestId(`workspace-tab-file_${name}`).first().click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Close", exact: true })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Open with…" })).toHaveCount(0);
  await page.keyboard.press("Escape");
}

function markdownRow(page: Page) {
  return page.getByTestId("file-panel-settings-row-ext:md");
}

function markdownDropdown(page: Page, value: string) {
  return markdownRow(page).getByRole("button", { name: `.md: ${value}`, exact: true });
}

function askAgain(page: Page) {
  return markdownRow(page).getByRole("button", { name: "Ask again for .md", exact: true });
}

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

async function expectStoredAssociations(page: Page, expected: Record<string, string>) {
  await expect.poll(() => storedFilePanelAssociations(page)).toEqual(expected);
}

async function associateMarkdownWithPlugin(page: Page) {
  await page.evaluate(() => {
    const key = "@paseo:app-settings";
    const settings = JSON.parse(localStorage.getItem(key) ?? "{}");
    settings.filePanelAssociations = { "ext:md": "plugin:file-panel-e2e/markdown" };
    localStorage.setItem(key, JSON.stringify(settings));
  });
  await page.reload();
}

async function enableVimKeybindings(page: Page) {
  // Turn on vim keybindings without discarding settings the test writes later.
  await page.addInitScript(() => {
    const key = "@paseo:app-settings";
    const settings = JSON.parse(localStorage.getItem(key) ?? "{}");
    localStorage.setItem(key, JSON.stringify({ ...settings, vimKeybindings: true }));
  });
}

async function runDirectoryPluginFilePanelsJourney(page: Page) {
  const workspace = await seedWorkspace({
    repoPrefix: "file-panels-",
    repo: {
      files: [
        { path: "notes.md", content: "# Built-in Markdown\n" },
        { path: "bytes.txt", content: "Bytes panel text document" },
      ],
    },
  });
  await writeFile(path.join(workspace.repoPath, "report.pdf"), PDF);
  try {
    await page.setViewportSize(WIDE);
    const gate = await installDaemonWebSocketGate(page);
    await gotoWorkspace(page, workspace.workspaceId);
    await approveClientPluginsInUi(page, [FILE_PANEL_PLUGIN_ID]);
    await openFileExplorer(page);

    await test.step("renders PDF bytes and opens a plugin screen from the file panel", async () => {
      await openWorkspaceFile(page, "report.pdf");
      await expect(page.getByText("PDF plugin: report.pdf", { exact: true })).toBeVisible();
      await expect(
        page.getByText(`Bytes ${PDF.length}; URL bytes ${PDF.length}`, { exact: true }),
      ).toBeVisible();
      await expect(
        page.getByText(`Workspace ${workspace.workspaceId}`, { exact: true }),
      ).toBeVisible();
      await expect(page.getByTitle("Document preview", { exact: true })).toHaveAttribute(
        "src",
        /^blob:/,
      );
      await expect(
        page.getByText(`Path ${path.join(workspace.repoPath, "report.pdf")}`, { exact: true }),
      ).toBeVisible();

      await page.getByRole("button", { name: "Open screen from file panel", exact: true }).click();
      await expect(page).toHaveURL(
        new RegExp(
          `/plugin/${FILE_PANEL_PLUGIN_ID}/surface/details\\?param\\.file=${encodeURIComponent("report.pdf")}$`,
        ),
      );
      await expect(page.getByText("File screen: report.pdf", { exact: true })).toBeVisible();
      await page.getByTestId("plugin-surface-close").click();
      await expect(page.getByText("PDF plugin: report.pdf", { exact: true })).toBeVisible();
    });

    await test.step("renders sandboxed document preview for .txt after dismissing picker", async () => {
      // A plugin panel claiming a text file competes with Source, so Paseo asks over the plugin.
      await openWorkspaceFile(page, "bytes.txt");
      await expect(page.getByText("Open .txt files with", { exact: true })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.getByText("Open .txt files with", { exact: true })).toBeHidden();
      await expect(page.getByText("PDF plugin: bytes.txt", { exact: true })).toBeVisible();
      await expect(page.getByTitle("Document preview", { exact: true })).toBeVisible();
      await expect(page.getByTitle("Document preview", { exact: true })).toHaveAttribute(
        "sandbox",
        "",
      );
      await expect(
        page
          .frameLocator('[title="Document preview"]')
          .getByText("Bytes panel text document", { exact: true }),
      ).toBeVisible();
    });

    await test.step("writes Markdown via file handle, rejects disk conflicts, and switches back to built-in Source", async () => {
      await openWorkspaceFile(page, "notes.md");
      await expect(filePanelPicker(page)).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(filePanelPicker(page)).toBeHidden();
      await expectBuiltinMarkdown(page, "Built-in Markdown");
      await expect(page.getByRole("button", { name: "Edit Markdown through plugin" })).toHaveCount(
        0,
      );

      await associateMarkdownWithPlugin(page);
      await expect(
        page.getByText("Plugin Markdown: # Built-in Markdown", { exact: true }),
      ).toBeVisible();

      gate.holdNextClientRequest("fs.file.write.request");
      await page.getByRole("button", { name: "Edit Markdown through plugin", exact: true }).click();
      await gate.waitForHeldClientRequest();
      await expect(page.getByTestId("workspace-tab-modified-file_notes.md")).toBeVisible();
      gate.releaseHeldClientRequest();
      await expect(
        page.getByText("Plugin Markdown: # Saved by plugin", { exact: true }),
      ).toBeVisible();
      await expectFileText(path.join(workspace.repoPath, "notes.md"), "# Saved by plugin\n");
      await expect(page.getByTestId("workspace-tab-modified-file_notes.md")).toBeHidden();

      // The disk changed since the plugin's last read or write: the write is rejected, not applied.
      await writeFile(path.join(workspace.repoPath, "notes.md"), "# Changed outside\n");
      await page.getByRole("button", { name: "Edit Markdown through plugin", exact: true }).click();
      await expect(
        page.getByText("Write rejected: changed on disk", { exact: true }),
      ).toBeVisible();
      expect(await readFile(path.join(workspace.repoPath, "notes.md"), "utf8")).toBe(
        "# Changed outside\n",
      );
      await expect(page.getByTestId("workspace-tab-modified-file_notes.md")).toBeVisible();

      let closePrompt = "";
      page.once("dialog", async (dialog) => {
        closePrompt = dialog.message();
        await dialog.dismiss();
      });
      await page
        .getByTestId("workspace-tab-file_notes.md")
        .filter({ visible: true })
        .first()
        .click({ button: "right" });
      await page.getByRole("menuitem", { name: "Close", exact: true }).click();
      await expect.poll(() => closePrompt).toContain("discard");

      await openWithFromTabMenu(page, "notes.md", "Markdown — Paseo");
      await selectFileView(page, "Source");
      await expect(
        page.getByTestId("file-source-editor").filter({ visible: true }).locator(".cm-content"),
      ).toHaveText("# Changed outside");
    });
  } finally {
    await workspace.cleanup();
  }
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
  await openWorkspaceFile(page, "notes.md");
  await expect(
    page.getByRole("radio", { name: BUILTIN_MARKDOWN_OPTION, exact: true }),
  ).toBeChecked();
  await expect(
    page.getByRole("radio", { name: "Rich Markdown — markdown-panel", exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("radio")).toHaveCount(2);
  await checkWideAndCompact(page, async () => {
    // The previous layout's picker animates out (the sheet slides down, the dialog fades),
    // so both pickers are mounted for a moment after a resize.
    await expect(page.getByRole("button", { name: "Use", exact: true })).toHaveCount(1);
    await expect(page.getByRole("button", { name: "Use", exact: true })).toBeInViewport({
      ratio: 1,
    });
  });

  await choosePanel(page, "Rich Markdown — markdown-panel", { remember: true });
  await expect(page.getByRole("textbox", { name: "Rich Markdown editor" })).toContainText(
    "Markdown panel example",
  );

  gate.holdNextClientRequest("fs.file.write.request");
  await page
    .getByRole("textbox", { name: "Rich Markdown editor", exact: true })
    .fill("# Edited by Rich Markdown\n\nSaved by the panel.\n");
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
      await openWorkspaceFile(page, "report.pdf");
      await expectPdfDocumentPreview(page);
    });

    await test.step("picks Rich Markdown, saves through the file handle, and remembers view across reload", async () => {
      await expectRichMarkdownPickerAndSave(page, gate, workspace.repoPath);
    });

    await test.step("switches between built-in Source and Rich Markdown, handles conflicts, and remembers association", async () => {
      // "Open with…" switches to Paseo's Markdown panel; its Source view is the editor, with
      // the cursor and vim mode in the panel's toolbar.
      await openWithFromTabMenu(page, "notes.md", BUILTIN_MARKDOWN_OPTION);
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
      await page
        .getByRole("textbox", { name: "Rich Markdown editor", exact: true })
        .fill("# Local edit\n");
      await writeFile(path.join(workspace.repoPath, "notes.md"), "# Conflicting external edit\n");
      await expect(page.getByTestId("rich-markdown-conflict")).toBeVisible();
      await page.getByRole("button", { name: "Overwrite", exact: true }).click();
      await expectFileText(path.join(workspace.repoPath, "notes.md"), "# Local edit\n");

      await openWorkspaceFile(page, "second.md");
      await expect(page.getByRole("textbox", { name: "Rich Markdown editor" })).toContainText(
        "Remembered panel",
      );
      await expect(filePanelPicker(page)).toBeHidden();
      await page.setViewportSize(COMPACT);
      await expectMarkdownEditor(page, "Remembered panel");
    });
  } finally {
    await workspace.cleanup();
  }
}

async function runMarkdownPickerJourney(page: Page) {
  const workspace = await seedWorkspace({
    repoPrefix: "file-panel-picker-",
    repo: {
      files: ["first", "second", "third", "fourth"].map((name) => ({
        path: `${name}.md`,
        content: `# ${name} heading\n`,
      })),
    },
  });
  try {
    await page.setViewportSize(WIDE);
    await gotoWorkspace(page, workspace.workspaceId);
    await approveClientPluginsInUi(page, [MARKDOWN_PANEL_PLUGIN_ID]);
    await openFileExplorer(page);

    await test.step("first open shows built-in under picker and remembers choice when asked", async () => {
      await openWorkspaceFile(page, "first.md");
      await expect(filePanelPicker(page)).toBeVisible();
      await expect(page.getByRole("radio", { name: BUILTIN_MARKDOWN_OPTION })).toBeChecked();
      await expect(page.getByRole("radio", { name: PLUGIN_MARKDOWN_OPTION })).not.toBeChecked();
      await expect(page.getByRole("radio")).toHaveCount(2);
      await expectBuiltinMarkdown(page, "first heading");

      await choosePanel(page, PLUGIN_MARKDOWN_OPTION, { remember: true });
      await expectPluginMarkdown(page, "first.md");
      expect(await storedFilePanelAssociations(page)).toEqual({ "ext:md": MARKDOWN_PANEL_ID });
      await openWorkspaceFile(page, "second.md");
      await expectPluginMarkdown(page, "second.md");
      await expect(filePanelPicker(page)).toBeHidden();
    });

    await test.step("forgetting from tab menu clears association, and Open with switches back in place", async () => {
      await openWithFromTabMenu(page, "second.md", "Always use for .md");
      await expectStoredAssociations(page, {});
      await expectPluginMarkdown(page, "second.md");

      await openWorkspaceFile(page, "third.md");
      await expect(filePanelPicker(page)).toBeVisible();
      await choosePanel(page, PLUGIN_MARKDOWN_OPTION, { remember: false });
      await expectPluginMarkdown(page, "third.md");
      expect(await storedFilePanelAssociations(page)).toEqual({});

      await openWithFromTabMenu(page, "third.md", BUILTIN_MARKDOWN_OPTION);
      await expectBuiltinMarkdown(page, "third heading");
      await expectFileTabOpen(page, "third.md");
      await selectFileView(page, "Source");
      await expect(page.getByTestId("file-source-editor").filter({ visible: true })).toBeVisible();
      await selectFileView(page, "Preview");
      await expectBuiltinMarkdown(page, "third heading");
    });

    await test.step("dismissing keeps built-in and reloading asks again on compact", async () => {
      await openWorkspaceFile(page, "fourth.md");
      await expect(filePanelPicker(page)).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(filePanelPicker(page)).toBeHidden();
      await expectBuiltinMarkdown(page, "fourth heading");

      await page.setViewportSize(COMPACT);
      await page.reload();
      await expect(filePanelPicker(page)).toBeVisible({ timeout: 30_000 });
      await expect(page.getByRole("button", { name: "Use", exact: true })).toBeInViewport({
        ratio: 1,
      });
    });
  } finally {
    await workspace.cleanup();
  }
}

async function runFilePanelSettingsJourney(page: Page) {
  const workspace = await seedWorkspace({
    repoPrefix: "file-panel-settings-",
    repo: { files: [{ path: "notes.md", content: "# notes heading\n" }] },
  });
  try {
    await page.setViewportSize(WIDE);
    await gotoWorkspace(page, workspace.workspaceId);
    await approveClientPluginsInUi(page, [MARKDOWN_PANEL_PLUGIN_ID]);
    await openSettings(page);
    await openSettingsSection(page, "chat");
    await expect(page.getByTestId("file-panel-settings")).toBeVisible();

    // Nothing remembered: the row asks every time and has nothing to forget.
    await expect(markdownDropdown(page, ASK_EVERY_TIME)).toBeVisible({ timeout: 30_000 });
    await expect(askAgain(page)).toBeDisabled();

    await markdownDropdown(page, ASK_EVERY_TIME).click();
    await expect(page.getByTestId("file-panel-settings-menu")).toBeVisible();
    await expect(page.getByRole("menuitem", { name: BUILTIN_MARKDOWN_OPTION })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: PLUGIN_MARKDOWN_OPTION })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: SOURCE_OPTION })).toHaveCount(0);
    await page.getByRole("menuitem", { name: PLUGIN_MARKDOWN_OPTION }).click();
    await expect(markdownDropdown(page, PLUGIN_MARKDOWN_OPTION)).toBeVisible();
    await expectStoredAssociations(page, { "ext:md": MARKDOWN_PANEL_ID });

    // The next open uses the plugin without asking.
    await gotoWorkspace(page, workspace.workspaceId);
    await openFileExplorer(page);
    await openWorkspaceFile(page, "notes.md");
    await expectPluginMarkdown(page, "notes.md");
    await expect(filePanelPicker(page)).toBeHidden();

    await page.setViewportSize(COMPACT);
    await page.goto("/settings/files");
    await expect(markdownDropdown(page, PLUGIN_MARKDOWN_OPTION)).toBeVisible({ timeout: 30_000 });
    await askAgain(page).scrollIntoViewIfNeeded();
    await expect(askAgain(page)).toBeInViewport({ ratio: 1 });
    await markdownDropdown(page, PLUGIN_MARKDOWN_OPTION).click();
    await expect(page.getByTestId("file-panel-settings-menu")).toBeVisible();
    await expect(page.getByRole("menuitem", { name: BUILTIN_MARKDOWN_OPTION })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menuitem", { name: BUILTIN_MARKDOWN_OPTION })).toBeHidden();

    // Ask again forgets the choice; the next open asks.
    await askAgain(page).click();
    await expect(markdownDropdown(page, ASK_EVERY_TIME)).toBeVisible();
    await expectStoredAssociations(page, {});
    await page.setViewportSize(WIDE);
    await gotoWorkspace(page, workspace.workspaceId);
    await expect(filePanelPicker(page)).toBeVisible({ timeout: 30_000 });
  } finally {
    await workspace.cleanup();
  }
}

test("directory plugins render PDF bytes and write Markdown through the file handle", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await withInstalledDirectoryPlugins(
    [{ id: FILE_PANEL_PLUGIN_ID, source: FILE_PANEL_SOURCE }],
    () => runDirectoryPluginFilePanelsJourney(page),
  );
});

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

test("opens Markdown with the built-in panel and its Preview and Source without asking", async ({
  page,
}) => {
  const workspace = await seedWorkspace({
    repoPrefix: "file-panel-builtins-",
    repo: { files: [{ path: "notes.md", content: "# notes heading\n" }] },
  });
  try {
    await page.setViewportSize(WIDE);
    await gotoWorkspace(page, workspace.workspaceId);
    await openFileExplorer(page);
    await openWorkspaceFile(page, "notes.md");
    await expectBuiltinMarkdown(page, "notes heading");
    await expect(viewControl(page).getByRole("button")).toHaveText(["Preview", "Source"]);
    await expect(filePanelPicker(page)).toBeHidden();
    await expectNoOpenWith(page, "notes.md");

    await selectFileView(page, "Source");
    await expect(page.getByTestId("file-source-editor").filter({ visible: true })).toBeVisible();
    await selectFileView(page, "Preview");
    await expectBuiltinMarkdown(page, "notes heading");

    await page.setViewportSize(COMPACT);
    await expectBuiltinMarkdown(page, "notes heading");
    await expect(
      viewControl(page).getByRole("button", { name: "Source", exact: true }),
    ).toBeInViewport({ ratio: 1 });
    await expect(filePanelPicker(page)).toBeHidden();
  } finally {
    await workspace.cleanup();
  }
});

test("asks once which panel opens Markdown and remembers it when told to", async ({ page }) => {
  test.setTimeout(120_000);
  await withInstalledDirectoryPlugins(
    [{ id: MARKDOWN_PANEL_PLUGIN_ID, source: MARKDOWN_PICKER_SOURCE }],
    () => runMarkdownPickerJourney(page),
  );
});

test("Settings > Files chooses which panel opens .md and asks again on request", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await withInstalledDirectoryPlugins(
    [{ id: MARKDOWN_PANEL_PLUGIN_ID, source: MARKDOWN_PICKER_SOURCE }],
    () => runFilePanelSettingsJourney(page),
  );
});

test("Settings > Chat & panes hides file panels when no plugin adds one", async ({ page }) => {
  await page.setViewportSize(WIDE);
  await page.goto("/settings/files");
  await expect(page).toHaveURL(/\/settings\/chat$/);
  await expect(page.getByTestId("file-panel-settings")).toHaveCount(0);
  await page.setViewportSize(COMPACT);
  await expect(page.getByTestId("file-panel-settings")).toHaveCount(0);
});

test("Settings > Chat & panes offers Source in place of a panel no host has, and forgets it", async ({
  page,
}) => {
  await page.addInitScript(() => {
    localStorage.setItem(
      "@paseo:app-settings",
      JSON.stringify({ filePanelAssociations: { "ext:pdf": "plugin:none/none" } }),
    );
  });
  await page.goto("/settings/files");
  const row = page.getByTestId("file-panel-settings-row-ext:pdf");
  const dropdown = row.getByRole("button", { name: ".pdf: Not on a connected host" });
  await expect(dropdown).toBeEnabled({ timeout: 30_000 });
  await dropdown.click();
  await expect(page.getByRole("menuitem", { name: SOURCE_OPTION })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menuitem", { name: SOURCE_OPTION })).toBeHidden();
  await row.getByRole("button", { name: "Ask again for .pdf", exact: true }).click();
  await expect(page.getByTestId("file-panel-settings")).toHaveCount(0);
});
