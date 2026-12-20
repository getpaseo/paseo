import { mkdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test, type Page } from "../support/fixtures";
import {
  expandFolder,
  expectFileTabOpen,
  expectFileText,
  openFileExplorer,
  openFileFromExplorer,
  openWorkspaceFile,
  replaceFileEditorText,
  selectFileView,
  visibleFileEditor,
  visibleFilePane,
} from "../support/helpers/file-explorer";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import { gotoWorkspace } from "../support/helpers/launcher";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { seedWorkspace, type SeededWorkspace } from "../support/helpers/seed-client";
import type { WithWorkspace } from "../support/helpers/with-workspace";

const APP_SETTINGS_KEY = "@paseo:app-settings";

function hasHorizontalOverflow(element: HTMLElement): boolean {
  return element.scrollWidth > element.clientWidth;
}

function fitsViewportWidth(element: HTMLElement): boolean {
  return element.scrollWidth === element.clientWidth;
}

function fileCallout(page: Page) {
  return visibleFilePane(page).getByRole("alert");
}

async function expectResubscribed(
  gate: Awaited<ReturnType<typeof installDaemonWebSocketGate>>,
  previousCount: number,
): Promise<void> {
  await expect
    .poll(() => gate.getClientRequestCount("fs.file.subscribe.request"), { timeout: 30_000 })
    .toBeGreaterThan(previousCount);
}

async function openTrackedFile(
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

async function recordFileCallouts(page: Page): Promise<void> {
  await page.evaluate(() => {
    const callouts: string[] = [];
    const recordAlert = (alert: Element) => {
      const text = alert.textContent?.trim();
      if (text && !callouts.includes(text)) callouts.push(text);
    };
    const record = (records: MutationRecord[]) => {
      for (const mutation of records) {
        if (
          !(mutation.target instanceof Element) ||
          !mutation.target.closest('[data-testid="workspace-file-pane"]')
        ) {
          continue;
        }
        for (const node of mutation.addedNodes) {
          if (!(node instanceof Element)) continue;
          if (node.matches('[role="alert"]')) recordAlert(node);
          for (const alert of node.querySelectorAll('[role="alert"]')) recordAlert(alert);
        }
      }
    };
    const observer = new MutationObserver(record);
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    Object.assign(globalThis, { __PASEO_RECORDED_FILE_CALLOUTS__: callouts });
  });
}

function recordedFileCallouts(page: Page): Promise<string[]> {
  return page.evaluate(
    () =>
      (globalThis as typeof globalThis & { __PASEO_RECORDED_FILE_CALLOUTS__?: string[] })
        .__PASEO_RECORDED_FILE_CALLOUTS__ ?? [],
  );
}

async function expectFileCalloutWasRendered(page: Page, title: string): Promise<void> {
  await expect
    .poll(() => recordedFileCallouts(page))
    .toEqual(expect.arrayContaining([expect.stringContaining(title)]));
}

async function writeExternalConflictWhileDirty(
  page: Page,
  filePath: string,
  input: { localContent: string; externalContent: string },
): Promise<void> {
  const pausedAt = await page.evaluate(() => Date.now());
  await page.clock.pauseAt(pausedAt + 1_000);
  try {
    await replaceFileEditorText(page, input.localContent);
    await page.clock.runFor(200);
    await writeFile(filePath, input.externalContent, "utf8");
    await expect(page.getByTestId("file-conflict-alert")).toBeVisible();
  } finally {
    await page.clock.resume();
  }
}

async function recordPreSaveReplay(
  page: Page,
  input: { staleText: string; finalText: string },
): Promise<void> {
  await page.evaluate(({ staleText, finalText }) => {
    const state = { replays: [] as string[], sawFinalText: false };
    const sample = () => {
      const editors = document.querySelectorAll(
        '[data-testid="workspace-file-pane"] [data-testid="file-source-editor"] .cm-content',
      );
      for (const editor of editors) {
        if (editor.getClientRects().length === 0) continue;
        const current = editor.textContent ?? "";
        if (current.includes(staleText)) state.replays.push(current);
        if (current.includes(finalText)) state.sawFinalText = true;
      }
    };
    sample();
    const observer = new MutationObserver(sample);
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    Object.assign(globalThis, {
      __PASEO_REPLAY_STATE__: state,
      __PASEO_REPLAY_OBSERVER__: observer,
    });
  }, input);
}

async function expectNoPreSaveReplay(page: Page, finalText: string): Promise<void> {
  await expect
    .poll(() =>
      page.evaluate(() => {
        const state = (
          globalThis as typeof globalThis & {
            __PASEO_REPLAY_STATE__?: { replays: string[]; sawFinalText: boolean };
          }
        ).__PASEO_REPLAY_STATE__;
        return state?.sawFinalText ?? false;
      }),
    )
    .toBe(true);
  const result = await page.evaluate(() => {
    const globals = globalThis as typeof globalThis & {
      __PASEO_REPLAY_STATE__?: { replays: string[]; sawFinalText: boolean };
      __PASEO_REPLAY_OBSERVER__?: MutationObserver;
    };
    globals.__PASEO_REPLAY_OBSERVER__?.disconnect();
    return globals.__PASEO_REPLAY_STATE__ ?? null;
  });
  expect(result, "pre-save replay recorder state should exist").not.toBeNull();
  expect(result!.sawFinalText, `recorder should observe "${finalText}"`).toBe(true);
  expect(result!.replays).toEqual([]);
}

async function expectNoFileCalloutWasRendered(page: Page): Promise<void> {
  await expect.poll(() => recordedFileCallouts(page)).toEqual([]);
}

async function expectOnlyFileCallout(page: Page, title: string): Promise<void> {
  await expect(fileCallout(page)).toHaveCount(1);
  await expect(fileCallout(page)).toContainText(title);
  await expect(visibleFilePane(page).getByText(title, { exact: true })).toHaveCount(1);
}

async function expectDeletedFileNotice(page: Page): Promise<void> {
  await expectOnlyFileCallout(page, "File deleted on disk");
  await expect(fileCallout(page)).toContainText("The open copy is preserved.");
  await expect(visibleFilePane(page).getByText("Changed on disk", { exact: true })).toHaveCount(0);
  await expect(fileCallout(page).getByRole("button", { name: "Overwrite" })).toHaveCount(0);
  await expect(fileCallout(page).getByRole("button", { name: "Reload" })).toHaveCount(0);
}

async function expectDirtyConflictCanReload(page: Page): Promise<void> {
  await expectOnlyFileCallout(page, "Changed on disk");
  await expect(fileCallout(page).getByRole("button", { name: "Overwrite" })).toBeEnabled();
  await expect(fileCallout(page).getByRole("button", { name: "Reload" })).toBeEnabled();
  page.once("dialog", (dialog) => dialog.accept());
  await fileCallout(page).getByRole("button", { name: "Reload" }).click();
  await expect(visibleFileEditor(page)).toContainText("const external = true;");
  await expect(fileCallout(page)).toHaveCount(0);
}

async function restoreFileAfterWatcherObservedTemporaryAbsence(input: {
  gate: Awaited<ReturnType<typeof installDaemonWebSocketGate>>;
  filePath: string;
  relativePath: string;
}): Promise<void> {
  const parkedPath = `${input.filePath}.saving`;
  input.gate.holdFileReads(input.relativePath);
  await rename(input.filePath, parkedPath);
  await input.gate.waitForFileUpdate(input.relativePath, "missing");
  await input.gate.waitForHeldFileRead();
  await writeFile(input.filePath, await readFile(parkedPath));
  await unlink(parkedPath);
  input.gate.releaseHeldFileRead();
}

test.describe("CodeMirror workspace file editing", () => {
  test("toggles comments using each file language's tokens", async ({ page, withWorkspace }) => {
    const workspace = await withWorkspace({ prefix: "file-comment-shortcut-" });
    const sources = [
      { filename: "comment.ts", content: "const value = 1;", commented: "// const value = 1;" },
      { filename: "comment.py", content: "value = 1", commented: "# value = 1" },
      { filename: "comment.css", content: "body {}", commented: "/* body {} */" },
    ];
    for (const source of sources) {
      await writeFile(path.join(workspace.repoPath, source.filename), source.content, "utf8");
    }
    await workspace.navigateTo();
    for (const source of sources) {
      await openWorkspaceFile(page, source.filename);
      const editor = visibleFileEditor(page);
      await editor.click();
      await editor.press("ControlOrMeta+/");
      await expect(editor).toHaveText(source.commented);
      await expect
        .poll(() => readFile(path.join(workspace.repoPath, source.filename), "utf8"))
        .toBe(source.commented);
      await editor.press("ControlOrMeta+/");
      await expect(editor).toHaveText(source.content);
      await expect
        .poll(() => readFile(path.join(workspace.repoPath, source.filename), "utf8"))
        .toBe(source.content);
    }
  });

  test("renders a lockfile-sized read-only source with a bounded CodeMirror DOM", async ({
    page,
  }) => {
    const session = await seedMockAgentWorkspace({
      repoPrefix: "file-source-lockfile-",
      title: "Large source",
      initialPrompt: "Generate a title and a git branch name. Return JSON only.",
    });
    const lockfile = `${'{"packages":['}${Array.from({ length: 42_000 }, (_, index) => `{"name":"package-${index}","version":"1.0.0"}`).join(",")}]}`;
    await writeFile(path.join(session.cwd, "package-lock.json"), lockfile, "utf8");

    try {
      await openAgentRoute(page, session);
      await openWorkspaceFile(page, "package-lock.json");

      await expect(page.getByTestId("file-source-editor")).toBeVisible();
      await expect(visibleFileEditor(page)).toContainText('"package-0"');
      await expect.poll(() => page.locator(".cm-line").count()).toBeLessThan(200);
    } finally {
      await session.cleanup();
    }
  });

  test("keeps the app interactive around a plain 11 MB source", async ({ page }) => {
    const session = await seedMockAgentWorkspace({
      repoPrefix: "file-source-plain-",
      title: "Plain large source",
      initialPrompt: "Generate a title and a git branch name. Return JSON only.",
    });
    await writeFile(
      path.join(session.cwd, "plain.txt"),
      "plain source\n".repeat(1_050_000),
      "utf8",
    );

    try {
      await openAgentRoute(page, session);
      await openWorkspaceFile(page, "plain.txt");
      await expect(page.getByTestId("file-source-editor")).toBeVisible();
      await expect(visibleFileEditor(page)).toContainText("plain source");
      await expect.poll(() => page.locator(".cm-line").count()).toBeLessThan(200);

      await page.getByTestId(`workspace-tab-agent_${session.agentId}`).first().click();
      await expect(page.getByTestId("message-input-root")).toBeVisible();
      await page.getByTestId("workspace-tab-file_plain.txt").first().click();
      await expect(page.getByTestId("file-source-editor")).toBeVisible();
    } finally {
      await session.cleanup();
    }
  });

  test("refuses a file above the display budget and keeps its tab recoverable", async ({
    page,
  }) => {
    const session = await seedMockAgentWorkspace({
      repoPrefix: "file-source-unsupported-",
      title: "Unsupported large source",
      initialPrompt: "Generate a title and a git branch name. Return JSON only.",
    });
    await writeFile(path.join(session.cwd, "too-large.txt"), "x".repeat(51 * 1024 * 1024), "utf8");

    try {
      await openAgentRoute(page, session);
      await openWorkspaceFile(page, "too-large.txt");
      await expect(page.getByTestId("file-source-too-large")).toContainText(
        "This file is too large to display",
      );

      await page.getByTestId(`workspace-tab-agent_${session.agentId}`).first().click();
      await expect(page.getByTestId("message-input-root")).toBeVisible();
      await page.getByTestId("workspace-tab-file_too-large.txt").first().click();
      await expect(page.getByTestId("file-source-too-large")).toBeVisible();
    } finally {
      await session.cleanup();
    }
  });

  test("clicking the editor focuses its pane beside an agent", async ({ page }) => {
    await page.addInitScript((settingsKey) => {
      localStorage.setItem(
        settingsKey,
        JSON.stringify({ openInSidePane: { explorerFiles: true } }),
      );
    }, APP_SETTINGS_KEY);
    const session = await seedMockAgentWorkspace({
      repoPrefix: "file-editing-pane-focus-",
      title: "Editor pane focus e2e",
      initialPrompt: "Generate a title and a git branch name. Return JSON only.",
    });
    await writeFile(
      path.join(session.cwd, "target.ts"),
      Array.from(
        { length: 80 },
        (_, index) => `export const line${index + 1} = ${index + 1};`,
      ).join("\n"),
      "utf8",
    );

    try {
      // Keep both tab rails available alongside the docked Explorer.
      await page.setViewportSize({ width: 1900, height: 900 });
      await openAgentRoute(page, session);

      await openWorkspaceFile(page, "target.ts");
      await expect(
        page
          .locator('[data-testid^="workspace-pane-"]')
          .getByTestId("workspace-tabs-row")
          .filter({ visible: true }),
      ).toHaveCount(2);

      await page
        .getByTestId(`workspace-tab-agent_${session.agentId}`)
        .filter({ visible: true })
        .click();
      await visibleFileEditor(page).click();
      await page.keyboard.press("Alt+Shift+W");

      await expect(page.getByTestId("workspace-tab-file_target.ts")).not.toBeVisible();
      await expect(
        page.getByTestId(`workspace-tab-agent_${session.agentId}`).filter({ visible: true }),
      ).toBeVisible();
    } finally {
      await session.cleanup();
    }
  });

  test("shows the full file path tooltip and tracks cursor and selection in Source", async ({
    page,
    withWorkspace,
  }) => {
    const workspace = await withWorkspace({ prefix: "file-editing-visuals-" });
    const relativePath = "src/deep/visuals.md";
    const sourcePath = path.join(workspace.repoPath, relativePath);
    await mkdir(path.dirname(sourcePath), { recursive: true });
    await writeFile(
      sourcePath,
      [...Array.from({ length: 11 }, (_, index) => `line ${index + 1}`), "abcdefghijklmnop"].join(
        "\n",
      ),
      "utf8",
    );
    await workspace.navigateTo();
    await openFileExplorer(page);
    await expandFolder(page, "src");
    await expandFolder(page, "deep");
    await openFileFromExplorer(page, "visuals.md");
    await expectFileTabOpen(page, relativePath);

    await page.getByTestId(`workspace-tab-file_${relativePath}`).first().hover();
    await expect(page.getByTestId(`workspace-tab-tooltip-file_${relativePath}`)).toHaveText(
      relativePath,
    );
    await expect(page.getByTestId("file-panel-bar")).not.toContainText("visuals.md");
    await expect(page.getByTestId("file-preview-mode")).toBeVisible();
    await selectFileView(page, "Source");

    const editorHost = page.getByTestId("file-source-editor");
    const content = visibleFileEditor(page);
    await content.click();
    await expect(editorHost.locator(".cm-cursor-primary")).toBeVisible();

    await content.press("ControlOrMeta+End");
    await expect(page.getByLabel(/Line 12, column \d+/)).toBeVisible();

    await content.press("ControlOrMeta+a");
    await expect(editorHost.locator(".cm-selectionBackground").first()).toBeVisible();
  });

  test("applies the interface font to portaled tooltips", async ({ page, withWorkspace }) => {
    await page.addInitScript(() => {
      localStorage.setItem("@paseo:app-settings", JSON.stringify({ uiFontFamily: "monospace" }));
    });
    const workspace = await withWorkspace({ prefix: "file-tooltip-font-" });
    const relativePath = "tooltip-font.txt";
    await writeFile(path.join(workspace.repoPath, relativePath), "tooltip font\n", "utf8");
    await workspace.navigateTo();
    await openWorkspaceFile(page, relativePath);

    await page.getByTestId(`workspace-tab-file_${relativePath}`).first().hover();

    await expect(
      page
        .getByTestId(`workspace-tab-tooltip-file_${relativePath}`)
        .getByText(relativePath, { exact: true }),
    ).toHaveCSS("font-family", "monospace");
  });

  test("wraps Markdown while source code remains horizontally scrollable", async ({
    page,
    withWorkspace,
  }) => {
    const workspace = await withWorkspace({ prefix: "file-editing-wrap-" });
    const longLine = "word ".repeat(300);
    await writeFile(path.join(workspace.repoPath, "notes.md"), `${longLine}\n`, "utf8");
    await writeFile(
      path.join(workspace.repoPath, "source.ts"),
      `const value = "${longLine}";\n`,
      "utf8",
    );
    await workspace.navigateTo();
    await openWorkspaceFile(page, "notes.md");
    await selectFileView(page, "Source");

    const markdownScroller = page
      .getByTestId("file-source-editor")
      .filter({ visible: true })
      .locator(".cm-scroller");
    await expect.poll(() => markdownScroller.evaluate(fitsViewportWidth)).toBe(true);

    await openWorkspaceFile(page, "source.ts");
    const sourceScroller = page
      .getByTestId("file-source-editor")
      .filter({ visible: true })
      .locator(".cm-scroller");
    await expect.poll(() => sourceScroller.evaluate(hasHorizontalOverflow)).toBe(true);
  });

  test("autosaves, overwrites conflicts, and preserves edits across tab churn", async ({
    page,
    withWorkspace,
  }) => {
    test.setTimeout(120_000);
    await page.clock.install({ time: Date.now() });
    const workspace = await withWorkspace({ prefix: "file-editing-source-" });
    const sourcePath = path.join(workspace.repoPath, "source.ts");
    await writeFile(sourcePath, "const initial = 1;\n", "utf8");
    await Promise.all(
      ["one.ts", "two.ts", "three.ts", "four.ts"].map((fileName) =>
        writeFile(path.join(workspace.repoPath, fileName), `// ${fileName}\n`, "utf8"),
      ),
    );
    await workspace.navigateTo();
    await openWorkspaceFile(page, "source.ts");

    await test.step("shows source editor metadata without preview switcher", async () => {
      await expect(page.getByTestId("file-source-editor")).toBeVisible();
      await expect(page.getByLabel(/File size/)).toBeVisible();
      await expect(page.getByLabel(/lines/)).toBeVisible();
      await expect(page.getByTestId("file-preview-mode")).toHaveCount(0);
    });

    await test.step("autosaves edits and clears dirty indicators", async () => {
      await replaceFileEditorText(page, "const autosaved = 2;\n");
      await expect(page.getByTestId("workspace-tab-modified-file_source.ts")).toBeVisible();
      await expect(page.getByLabel("Editor status dirty")).toBeVisible();
      await expect(page.getByLabel("Editor status clean")).toBeVisible({ timeout: 5_000 });
      await expect(page.getByTestId("workspace-tab-modified-file_source.ts")).not.toBeVisible();
      await expectFileText(sourcePath, "const autosaved = 2;\n");
    });

    await test.step("applies external disk updates when clean", async () => {
      await writeFile(sourcePath, "const external = 4;\nconst line = 2;\n", "utf8");
      await expect(visibleFileEditor(page)).toContainText("const external = 4;");
      await expect(page.getByLabel("3 lines")).toBeVisible();
    });

    await test.step("resolves a conflict by overwriting disk and keeps content across tab churn", async () => {
      await writeExternalConflictWhileDirty(page, sourcePath, {
        localContent: "const localWins = 5;\n",
        externalContent: "const diskLoses = 6;\n",
      });
      await page.getByRole("button", { name: "Overwrite", exact: true }).click();
      await expectFileText(sourcePath, "const localWins = 5;\n");
      for (const fileName of ["one.ts", "two.ts", "three.ts", "four.ts"]) {
        await openWorkspaceFile(page, fileName);
      }
      await openWorkspaceFile(page, "source.ts");
      await expect(visibleFileEditor(page)).toContainText("const localWins = 5;");
    });
  });

  test("saves immediately on Control+s before autosave fires", async ({ page, withWorkspace }) => {
    await page.clock.install({ time: Date.now() });
    const workspace = await withWorkspace({ prefix: "file-editing-save-shortcut-" });
    const sourcePath = path.join(workspace.repoPath, "shortcut.ts");
    await writeFile(sourcePath, "const initial = 1;\n", "utf8");
    await workspace.navigateTo();
    await openWorkspaceFile(page, "shortcut.ts");
    await expect(visibleFileEditor(page)).toContainText("const initial = 1;");

    const pausedAt = await page.evaluate(() => Date.now());
    await page.clock.pauseAt(pausedAt + 1_000);
    await replaceFileEditorText(page, "const immediate = 3;\n");
    await page.clock.runFor(200);
    expect(await readFile(sourcePath, "utf8")).toBe("const initial = 1;\n");

    await visibleFileEditor(page).press("Control+s");
    await page.clock.runFor(200);
    await expectFileText(sourcePath, "const immediate = 3;\n");
    await page.clock.resume();
  });

  test("restores live file updates after reconnect", async ({ page, withWorkspace }) => {
    test.setTimeout(90_000);
    const gate = await installDaemonWebSocketGate(page);
    const relativePath = "reconnect.ts";
    const filePath = await openTrackedFile(page, withWorkspace, {
      prefix: "file-editing-reconnect-",
      relativePath,
      content: "const beforeReconnect = 1;\n",
    });
    await expect(visibleFileEditor(page)).toContainText("const beforeReconnect = 1;");
    await gate.waitForFileSubscription(relativePath);

    const subscriptionCount = gate.getClientRequestCount("fs.file.subscribe.request");
    await gate.drop();
    gate.restore();
    await expectResubscribed(gate, subscriptionCount);
    await writeFile(filePath, "const afterReconnect = 2;\n", "utf8");
    await expect(visibleFileEditor(page)).toContainText("const afterReconnect = 2;");
  });

  test("preserves a UTF-8 BOM and uses the first line separator after saving", async ({
    page,
    withWorkspace,
  }) => {
    const workspace = await withWorkspace({ prefix: "file-editing-encoding-" });
    const sourcePath = path.join(workspace.repoPath, "windows.ts");
    await writeFile(
      sourcePath,
      Buffer.from("\uFEFFconst initial = true;\r\nconst mixed = true;\n", "utf8"),
    );
    await workspace.navigateTo();
    await openWorkspaceFile(page, "windows.ts");

    await replaceFileEditorText(page, "const saved = true;\nconst normalized = true;\n");
    await visibleFileEditor(page).press("Control+s");

    const expected = Buffer.from(
      "\uFEFFconst saved = true;\r\nconst normalized = true;\r\n",
      "utf8",
    ).toString("hex");
    await expect.poll(async () => (await readFile(sourcePath)).toString("hex")).toBe(expected);
  });

  test("warns before closing a panel with an unsaved draft", async ({ page, withWorkspace }) => {
    await page.clock.install({ time: Date.now() });
    const workspace = await withWorkspace({ prefix: "file-editing-draft-" });
    const sourcePath = path.join(workspace.repoPath, "draft.ts");
    await writeFile(sourcePath, "const initial = 1;\n", "utf8");
    await workspace.navigateTo();
    await openWorkspaceFile(page, "draft.ts");

    await writeExternalConflictWhileDirty(page, sourcePath, {
      localContent: "const local = 2;\n",
      externalContent: "const external = 3;\n",
    });
    await expect(page.getByTestId("workspace-tab-modified-file_draft.ts")).toBeVisible();

    let closePrompt = "";
    page.once("dialog", async (dialog) => {
      closePrompt = dialog.message();
      await dialog.dismiss();
    });
    await page
      .getByTestId("workspace-tab-file_draft.ts")
      .filter({ visible: true })
      .first()
      .click({ button: "right" });
    await page.getByRole("menuitem", { name: "Close", exact: true }).click();
    expect(closePrompt).toContain("Closing it will discard the draft.");

    await expect(page.getByTestId("file-source-editor")).toBeVisible();
    await expect(page.getByTestId("workspace-tab-modified-file_draft.ts")).toBeVisible();
  });

  test("persists Vim keybindings and reports Vim mode with cursor position", async ({
    page,
    withWorkspace,
  }) => {
    test.setTimeout(90_000);
    const workspace = await withWorkspace({ prefix: "file-editing-vim-" });
    await writeFile(path.join(workspace.repoPath, "vim.ts"), "const vim = true;\n", "utf8");

    await page.goto("/settings/editor");
    const toggle = page.getByRole("switch", { name: "Vim keybindings" });
    await expect(toggle).toBeVisible();
    await toggle.click();
    await expect(toggle).toBeChecked();
    await page.reload();
    await expect(page.getByRole("switch", { name: "Vim keybindings" })).toBeChecked();

    await workspace.navigateTo();
    await openWorkspaceFile(page, "vim.ts");
    await expect(page.getByLabel("Vim mode NORMAL")).toBeVisible();
    await expect(page.getByLabel("Line 1, column 1")).toBeVisible();
    await visibleFileEditor(page).click();
    await visibleFileEditor(page).press("i");
    await expect(page.getByLabel("Vim mode INSERT")).toBeVisible();
    await visibleFileEditor(page).press("Escape");
    await expect(page.getByLabel("Vim mode NORMAL")).toBeVisible();
  });
});

test.describe("Workspace file change conflicts", () => {
  test("a temporary write gap never renders a disk-change callout", async ({
    page,
    withWorkspace,
  }) => {
    const gate = await installDaemonWebSocketGate(page);
    const relativePath = "temporary-gap.ts";
    const filePath = await openTrackedFile(page, withWorkspace, {
      prefix: "file-temporary-gap-",
      relativePath,
      content: "const preserved = true;\n",
    });
    await expect(visibleFileEditor(page)).toContainText("const preserved = true;");
    await recordFileCallouts(page);

    await restoreFileAfterWatcherObservedTemporaryAbsence({ gate, filePath, relativePath });
    await replaceFileEditorText(page, "const local = true;\n");

    await expect.poll(() => readFile(filePath, "utf8")).toContain("const local = true;");
    await expect(fileCallout(page)).toHaveCount(0);
    await expectNoFileCalloutWasRendered(page);
  });

  test("an identical atomic rewrite never renders a disk-change callout", async ({
    page,
    withWorkspace,
  }) => {
    const gate = await installDaemonWebSocketGate(page);
    const relativePath = "identical-rewrite.ts";
    const content = "const preserved = true;\n";
    const filePath = await openTrackedFile(page, withWorkspace, {
      prefix: "file-identical-rewrite-",
      relativePath,
      content,
    });
    await gate.waitForFileSubscription(relativePath);
    await recordFileCallouts(page);

    gate.holdNextReadyFileUpdate(relativePath);
    await writeFile(`${filePath}.tmp`, content, "utf8");
    await rename(`${filePath}.tmp`, filePath);
    await gate.waitForHeldReadyFileUpdate();
    await replaceFileEditorText(page, "const local = true;\n");
    gate.releaseHeldReadyFileUpdate();

    await expect.poll(() => readFile(filePath, "utf8")).toContain("const local = true;");
    await expect(fileCallout(page)).toHaveCount(0);
    await expectNoFileCalloutWasRendered(page);
  });

  test("a save watcher refresh never replays the pre-save buffer", async ({
    page,
    withWorkspace,
  }) => {
    const gate = await installDaemonWebSocketGate(page);
    const relativePath = "save-refresh.ts";
    const filePath = await openTrackedFile(page, withWorkspace, {
      prefix: "file-save-refresh-",
      relativePath,
      content: "const before = true;\n",
    });
    await expect(visibleFileEditor(page)).toContainText("const before = true;");
    await recordFileCallouts(page);
    gate.holdNextReadyFileUpdate(relativePath);

    await replaceFileEditorText(page, "const saved = true;\n");
    await expect.poll(() => readFile(filePath, "utf8")).toContain("const saved = true;");
    await gate.waitForHeldReadyFileUpdate();
    await recordPreSaveReplay(page, {
      staleText: "const before = true;",
      finalText: "const afterRefresh = true;",
    });
    gate.releaseHeldReadyFileUpdate();
    // Flush the FIFO WebSocket with a follow-up clean disk update after the released echo.
    await writeFile(filePath, "const afterRefresh = true;\n", "utf8");
    await expect(visibleFileEditor(page)).toContainText("const afterRefresh = true;");

    await expectNoPreSaveReplay(page, "const afterRefresh = true;");
    await expect(fileCallout(page)).toHaveCount(0);
    await expectNoFileCalloutWasRendered(page);
  });

  test("a viewed file deleted and written back shows the new file", async ({
    page,
    withWorkspace,
  }) => {
    const filePath = await openTrackedFile(page, withWorkspace, {
      prefix: "file-clean-replacement-",
      relativePath: "inventory.md",
      content: "# Before\n",
    });
    await expect(visibleFilePane(page).getByText("Before", { exact: true })).toBeVisible();

    await unlink(filePath);
    await expectDeletedFileNotice(page);
    await expect(visibleFilePane(page).getByText("Before", { exact: true })).toBeVisible();
    await writeFile(filePath, "# After\n", "utf8");

    await expect(visibleFilePane(page).getByText("After", { exact: true })).toBeVisible();
    await expect(fileCallout(page)).toHaveCount(0);
  });

  test("a deleted file keeps the open copy with one notice and no resolution actions", async ({
    page,
    withWorkspace,
  }) => {
    const filePath = await openTrackedFile(page, withWorkspace, {
      prefix: "file-deleted-",
      relativePath: "deleted.ts",
      content: "const present = true;\n",
    });
    await expect(visibleFileEditor(page)).toContainText("const present = true;");
    await recordFileCallouts(page);
    await unlink(filePath);
    await expectDeletedFileNotice(page);
    await expectFileCalloutWasRendered(page, "File deleted on disk");
    await expect(visibleFileEditor(page)).toContainText("const present = true;");
  });

  test("a path that stops being a file keeps the open copy and follows the file back", async ({
    page,
    withWorkspace,
  }) => {
    const gate = await installDaemonWebSocketGate(page);
    const relativePath = "retry.ts";
    const filePath = await openTrackedFile(page, withWorkspace, {
      prefix: "file-check-error-",
      relativePath,
      content: "const before = true;\n",
    });
    await expect(visibleFileEditor(page)).toContainText("const before = true;");

    await unlink(filePath);
    await mkdir(filePath);
    await gate.waitForFileUpdate(relativePath, "error");
    await expect(visibleFileEditor(page)).toContainText("const before = true;");

    await rm(filePath, { recursive: true });
    await writeFile(filePath, "const after = true;\n", "utf8");

    await expect(visibleFileEditor(page)).toContainText("const after = true;");
    await expect(fileCallout(page)).toHaveCount(0);
  });

  test("a changed file with local edits offers overwrite and a working reload", async ({
    page,
    withWorkspace,
  }) => {
    await page.clock.install({ time: Date.now() });
    const filePath = await openTrackedFile(page, withWorkspace, {
      prefix: "file-dirty-conflict-",
      relativePath: "source.ts",
      content: "const before = true;\n",
    });
    await writeExternalConflictWhileDirty(page, filePath, {
      localContent: "const local = true;\n",
      externalContent: "const external = true;\n",
    });
    await expectDirtyConflictCanReload(page);
  });
});

test.describe("File target transitions", () => {
  let workspace: SeededWorkspace;

  test.beforeAll(async () => {
    workspace = await seedWorkspace({
      repoPrefix: "file-transition-",
      repo: {
        files: [
          { path: "src/a.ts", content: "export const sourceA = true;\n" },
          { path: "src/b.ts", content: "export const sourceB = true;\n" },
          { path: "docs/b.md", content: "# Markdown B\n" },
        ],
      },
    });
  });

  test.afterAll(async () => workspace?.cleanup());

  async function openSourceA(page: Page) {
    await openFileExplorer(page);
    await expandFolder(page, "src");
    await openFileFromExplorer(page, "a.ts");
    await expect(page.getByText("export const sourceA = true;")).toBeVisible({ timeout: 30_000 });
  }

  async function assertHeldFileTransition(
    page: Page,
    targetPath: string,
    finalText: string,
    gate: Awaited<ReturnType<typeof installDaemonWebSocketGate>>,
  ) {
    await page.evaluate(() => {
      const originalChip = document.querySelector('[data-testid="workspace-tab-file_src/a.ts"]');
      (
        window as typeof window & { __fileTransitionOriginalChip?: Element | null }
      ).__fileTransitionOriginalChip = originalChip;
    });
    await page.evaluate((tabTestId) => {
      const timeline: Array<{ chip: boolean; loading: boolean; unavailable: boolean }> = [];
      const sample = () => {
        const next = {
          chip: Boolean(document.querySelector(`[data-testid="${tabTestId}"]`)),
          loading: Boolean(document.querySelector('[data-testid="file-preview-loading"]')),
          unavailable: Boolean(document.querySelector('[data-testid="file-preview-unsupported"]')),
        };
        if (JSON.stringify(timeline.at(-1)) !== JSON.stringify(next)) timeline.push(next);
      };
      sample();
      const observer = new MutationObserver(sample);
      observer.observe(document.body, { childList: true, subtree: true, characterData: true });
      (
        window as typeof window & { __fileTransitionTimeline?: typeof timeline }
      ).__fileTransitionTimeline = timeline;
      (
        window as typeof window & { __fileTransitionObserver?: MutationObserver }
      ).__fileTransitionObserver = observer;
    }, `workspace-tab-file_${targetPath}`);
    await openFileFromExplorer(page, targetPath.split("/").pop() as string);
    await gate.waitForHeldFileRead();

    const targetChip = page.getByTestId(`workspace-tab-file_${targetPath}`).first();
    await expect(targetChip).toBeVisible();
    await expect(targetChip).toContainText(targetPath.split("/").pop() as string);
    await expect(page.getByTestId("file-preview-loading")).toBeVisible();
    await expect(page.getByTestId("file-preview-unsupported")).toHaveCount(0);
    await expect(page.getByText("export const sourceA = true;")).toHaveCount(0);

    const chipIdentity = await page.evaluate((tabTestId) => {
      const windowWithOriginal = window as typeof window & {
        __fileTransitionOriginalChip?: Element | null;
      };
      const originalChip = windowWithOriginal.__fileTransitionOriginalChip ?? null;
      const currentChip = document.querySelector(`[data-testid="${tabTestId}"]`);
      return {
        originalStillConnected: originalChip?.isConnected ?? false,
        sameNode: originalChip === currentChip,
      };
    }, `workspace-tab-file_${targetPath}`);
    expect(chipIdentity).toEqual({ originalStillConnected: true, sameNode: true });

    const heldTimeline = await page.evaluate(
      () =>
        (
          window as typeof window & {
            __fileTransitionTimeline?: Array<{
              chip: boolean;
              loading: boolean;
              unavailable: boolean;
            }>;
          }
        ).__fileTransitionTimeline ?? [],
    );
    expect(heldTimeline).toContainEqual(expect.objectContaining({ chip: true, loading: true }));
    expect(heldTimeline).not.toContainEqual(expect.objectContaining({ unavailable: true }));
    const descriptorIndex = heldTimeline.findIndex((sample) => sample.chip);
    expect(heldTimeline.slice(descriptorIndex)).not.toContainEqual(
      expect.objectContaining({ chip: false }),
    );

    gate.releaseHeldFileRead();
    await expect(page.getByText(finalText)).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("file-preview-loading")).toHaveCount(0);
    const timeline = await page.evaluate(() => {
      const windowWithTimeline = window as typeof window & {
        __fileTransitionTimeline?: Array<{
          chip: boolean;
          loading: boolean;
          unavailable: boolean;
        }>;
        __fileTransitionObserver?: MutationObserver;
      };
      windowWithTimeline.__fileTransitionObserver?.disconnect();
      return windowWithTimeline.__fileTransitionTimeline ?? [];
    });
    expect(
      timeline.filter((sample, index) => sample.loading && !timeline[index - 1]?.loading),
    ).toHaveLength(1);
  }

  test("keeps the Markdown descriptor and loading state stable through a real delayed read", async ({
    page,
  }) => {
    const gate = await installDaemonWebSocketGate(page);
    gate.holdFileReads("docs/b.md");
    await page.reload();
    await gotoWorkspace(page, workspace.workspaceId);
    await openSourceA(page);
    await expandFolder(page, "docs");
    await assertHeldFileTransition(page, "docs/b.md", "Markdown B", gate);
  });

  test("keeps the source descriptor and loading state stable through a real delayed read", async ({
    page,
  }) => {
    const gate = await installDaemonWebSocketGate(page);
    gate.holdFileReads("src/b.ts");
    await page.reload();
    await gotoWorkspace(page, workspace.workspaceId);
    await openSourceA(page);
    await assertHeldFileTransition(page, "src/b.ts", "export const sourceB = true;", gate);
  });
});
