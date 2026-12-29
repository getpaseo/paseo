import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test, type Page } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { commandCenterSection, openCommandCenter } from "../support/helpers/command-center";
import { submitMessageWithButton, visibleComposerLocator } from "../support/helpers/composer";
import {
  downloadFileFromPreview,
  expectFileTabOpen,
  RED_PIXEL,
  visibleFileEditor,
  visibleFilePane,
} from "../support/helpers/file-explorer";
import { installLocalDesktopHost } from "../support/helpers/local-desktop-host";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { seedWorkspace } from "../support/helpers/seed-client";
import { selectWorkspaceInSidebar } from "../support/helpers/sidebar";
import { waitForSidebarHydration } from "../support/helpers/workspace-ui";

const CONTEXT_MENU_REPLY = [
  "Read [the report](data/report.csv), the [settings](.config/nested/file-55.json),",
  "the [data folder](data) or the [website](https://example.test/docs).",
  "Nothing is at gone.md.",
].join(" ");

const UNIFIED_LINKS_REPLY = [
  "Open [general settings](paseo://settings/general),",
  "[editor link](vscode://file/tmp/example.ts),",
  "[blocked pairing](paseo://pair#offer=secret),",
  "or [blocked script](javascript:alert(1)).",
].join(" ");

interface LinkedFile {
  target: string;
  fileName: string;
  content: string;
}

async function seedAgentWithFileLink(input: LinkedFile) {
  return seedMockAgentWorkspace({
    repoPrefix: "assistant-file-link-",
    title: "Chat file link e2e",
    initialPrompt: "Show the file link",
    featureValues: { mockAssistantResponse: `Open \`${input.target}\` now` },
    repo: { files: [{ path: input.fileName, content: input.content }] },
  });
}

async function seedLinkedContextMenuFiles() {
  return seedMockAgentWorkspace({
    repoPrefix: "file-link-menu-",
    title: "File link actions",
    initialPrompt: "Show the links",
    featureValues: { mockAssistantResponse: CONTEXT_MENU_REPLY },
    repo: {
      files: [
        { path: "data/report.csv", content: "name,total\nalpha,1\n" },
        // Enough siblings that the target row starts outside the tree's viewport.
        ...Array.from({ length: 60 }, (_, index) => ({
          path: `.config/nested/file-${String(index).padStart(2, "0")}.json`,
          content: "{}\n",
        })),
      ],
    },
  });
}

async function openAssistantMarkdownLink(page: Page, name: string): Promise<void> {
  await replyLink(page, name).first().click();
}

async function returnToAssistant(page: Page, agentId: string): Promise<void> {
  await page.getByTestId(`workspace-tab-agent_${agentId}`).filter({ visible: true }).click();
}

async function openAssistantInlinePath(page: Page, token: string): Promise<void> {
  await page.getByText(token, { exact: true }).click();
}

async function expectPreviewText(page: Page, text: string): Promise<void> {
  await expect(visibleFilePane(page).getByText(text, { exact: true })).toBeVisible();
}

function replyLink(page: Page, name: string) {
  return page.getByTestId("assistant-message").getByRole("link", { name, exact: true });
}

function linkMenu(page: Page) {
  return page.getByTestId("markdown-link-menu");
}

function selectedTreeRow(page: Page) {
  return page.locator('[data-testid^="file-explorer-row-"][aria-selected="true"]');
}

async function expectMenuItems(page: Page, names: string[]) {
  await expect(linkMenu(page).getByRole("menuitem")).toHaveText(names);
}

async function dismissMenu(page: Page) {
  await page.keyboard.press("Escape");
  await expect(linkMenu(page)).toHaveCount(0);
}

test.describe("Assistant file links", () => {
  test("keeps a linked file beside the chat while replying on desktop", async ({ page }) => {
    const session = await seedAgentWithFileLink({
      target: "review.ts:2",
      fileName: "review.ts",
      content: "// Release checklist\nexport const ready = true;\n",
    });
    try {
      await installLocalDesktopHost(page, session.cwd, { platform: "darwin" });
      await openAgentRoute(page, session);
      await openAssistantInlinePath(page, "review.ts:2");

      const editor = visibleFileEditor(page);
      const composer = visibleComposerLocator(page);
      await expect(editor).toContainText("export const ready");
      await expect(composer).toBeInViewport();
      const chatBox = (await composer.boundingBox())!;
      const fileBox = (await editor.boundingBox())!;
      expect(fileBox.x).toBeGreaterThanOrEqual(chatBox.x + chatBox.width);

      await page.getByTestId("user-message").filter({ hasText: "Show the file link" }).click();
      await composer.click();
      await expect(editor).toBeInViewport();

      const reply = "Is this ready to ship?";
      await submitMessageWithButton(page, reply);
      await expect(page.getByTestId("user-message").filter({ hasText: reply })).toBeVisible();
      await expect(editor).toBeInViewport();
      await expect(editor).toContainText("export const ready");
    } finally {
      await session.cleanup();
    }
  });

  test("downloads an assistant-linked binary outside the workspace", async ({ page }, testInfo) => {
    const filePath = testInfo.outputPath("outside.bin");
    const source = Buffer.from([0, 1, 128, 255]);
    await writeFile(filePath, source);
    const session = await seedMockAgentWorkspace({
      repoPrefix: "outside-binary-",
      title: "Outside binary",
      initialPrompt: "Show the file",
      featureValues: { mockAssistantResponse: `[Open binary](${filePath})` },
    });
    try {
      await openAgentRoute(page, session);
      await openAssistantMarkdownLink(page, "Open binary");
      const downloaded = await downloadFileFromPreview(page);
      expect(downloaded.suggestedFilename()).toBe("outside.bin");
      const savedFile = testInfo.outputPath("downloaded.bin");
      await downloaded.saveAs(savedFile);
      expect(await readFile(savedFile)).toEqual(source);
    } finally {
      await session.cleanup();
    }
  });

  test("opens explicit screenshot links and explains missing files", async ({ page }) => {
    const session = await seedMockAgentWorkspace({
      repoPrefix: "screenshot-markdown-link-",
      title: "Screenshot file links",
      initialPrompt: "Show screenshots",
      featureValues: {
        mockAssistantResponse:
          "[Capture](.dev/tablet-review/capture.png) [Missing capture](.dev/tablet-review/missing.png)",
      },
    });
    try {
      await mkdir(path.join(session.cwd, ".dev/tablet-review"), { recursive: true });
      await writeFile(path.join(session.cwd, ".dev/tablet-review/capture.png"), RED_PIXEL);
      await openAgentRoute(page, session);
      await test.step("Open the linked screenshot", async () => {
        await openAssistantMarkdownLink(page, "Capture");
        await expectFileTabOpen(page, ".dev/tablet-review/capture.png");
        await expect(page.getByTestId("image-file-preview-canvas")).toBeVisible();
      });
      await test.step("Explain why the missing screenshot cannot open", async () => {
        await returnToAssistant(page, session.agentId);
        await openAssistantMarkdownLink(page, "Missing capture");
        await expectFileTabOpen(page, ".dev/tablet-review/missing.png");
        await expect(page.getByText("File not found", { exact: true })).toBeVisible();
        await expect(page.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
      });
    } finally {
      await session.cleanup();
    }
  });

  test("opens a file followed by a Korean particle in assistant prose", async ({ page }) => {
    const session = await seedMockAgentWorkspace({
      repoPrefix: "korean-prose-",
      title: "Korean file link",
      initialPrompt: "요약 파일을 알려 주세요.",
      featureValues: { mockAssistantResponse: "결과는 docs/요약.md에 있습니다." },
      repo: { files: [{ path: "docs/요약.md", content: "# 작업 요약\n" }] },
    });
    try {
      await openAgentRoute(page, session);
      const link = page.getByRole("link", { name: "docs/요약.md", exact: true });
      await expect(link).toBeVisible();
      await link.click();
      await expectFileTabOpen(page, "docs/요약.md");
      await expectPreviewText(page, "작업 요약");
    } finally {
      await session.cleanup();
    }
  });

  test("opens the non-ASCII file named by an assistant markdown link", async ({ page }) => {
    const session = await seedMockAgentWorkspace({
      repoPrefix: "encoded-markdown-link-",
      title: "Non-ASCII file link",
      initialPrompt: "Show the report link",
      featureValues: { mockAssistantResponse: "[报告](docs/reports/开户赠金.md)" },
      repo: { files: [{ path: "docs/reports/开户赠金.md", content: "# Report opened\n" }] },
    });
    try {
      await openAgentRoute(page, session);
      await openAssistantMarkdownLink(page, "报告");
      await expectFileTabOpen(page, "docs/reports/开户赠金.md");
      await expectPreviewText(page, "Report opened");
    } finally {
      await session.cleanup();
    }
  });

  for (const order of ["raw-first", "href-first"] as const) {
    test(`opens literal and encoded percent filenames independently ${order}`, async ({ page }) => {
      const session = await seedMockAgentWorkspace({
        repoPrefix: "percent-link-cache-",
        title: "Distinct file links",
        initialPrompt: "Show both filenames",
        featureValues: {
          mockAssistantResponse: "Raw `literal%20.md`. [Decoded](literal%20.md).",
        },
        repo: {
          files: [
            { path: "literal%20.md", content: "# Literal filename\n" },
            { path: "literal .md", content: "# Decoded filename\n" },
          ],
        },
      });
      try {
        await openAgentRoute(page, session);
        const links = order === "raw-first" ? ["raw", "href"] : ["href", "raw"];
        for (const link of links) {
          await returnToAssistant(page, session.agentId);
          if (link === "raw") {
            await openAssistantInlinePath(page, "literal%20.md");
            await expectFileTabOpen(page, "literal%20.md");
            await expectPreviewText(page, "Literal filename");
          } else {
            await openAssistantMarkdownLink(page, "Decoded");
            await expectFileTabOpen(page, "literal .md");
            await expectPreviewText(page, "Decoded filename");
          }
        }
      } finally {
        await session.cleanup();
      }
    });
  }

  test("jumps to each relative reference to the same file", async ({ page }) => {
    const session = await seedMockAgentWorkspace({
      repoPrefix: "relative-reference-qa-",
      title: "Relative line references",
      initialPrompt: "Show both references",
      featureValues: {
        mockAssistantResponse: "First `src/router.go:46`. Then `src/router.go:403`.",
      },
      repo: {
        files: [
          {
            path: "src/router.go",
            content: Array.from({ length: 450 }, (_, n) => `// line ${n + 1}`).join("\n"),
          },
        ],
      },
    });
    try {
      await openAgentRoute(page, session);
      for (const line of [46, 403, 46]) {
        await returnToAssistant(page, session.agentId);
        await openAssistantInlinePath(page, `src/router.go:${line}`);
        await expect(page.getByLabel(`Line ${line}, column 1`)).toBeVisible();
      }
    } finally {
      await session.cleanup();
    }
  });

  test("shows an absolute POSIX assistant file link relative to the workspace on hover", async ({
    page,
  }) => {
    const workspace = await seedWorkspace({ repoPrefix: "file-link-tooltip-" });
    const filePath = path.join(workspace.repoPath, "src", "target.ts");
    try {
      const agent = await workspace.client.createAgent({
        provider: "mock",
        cwd: workspace.repoPath,
        workspaceId: workspace.workspaceId,
        title: "Absolute file link tooltip",
        modeId: "load-test",
        model: "e2e-fast-stream",
        initialPrompt: "Show the file link",
        featureValues: { mockAssistantResponse: `[Open target](${filePath}:42-45)` },
      });
      await gotoAppShell(page);
      await waitForSidebarHydration(page);
      await selectWorkspaceInSidebar(page, workspace.workspaceId);
      await returnToAssistant(page, agent.id);

      const fileLink = page.getByRole("link", { name: "Open target" }).first();
      await expect(fileLink).toBeVisible({ timeout: 15_000 });
      await expect(fileLink).not.toHaveAttribute("title");
      await fileLink.hover();
      await expect(page.getByRole("tooltip")).toContainText("src/target.ts:42-45");
    } finally {
      await workspace.cleanup();
    }
  });

  test("opens an assistant file link at its referenced line", async ({ page }) => {
    const target = "target.ts:42";
    const session = await seedAgentWithFileLink({
      target,
      fileName: "target.ts",
      content: Array.from(
        { length: 80 },
        (_, index) => `export const line${index + 1} = ${index + 1};`,
      ).join("\n"),
    });

    try {
      await openAgentRoute(page, session);

      const fileLink = page.getByText(target, { exact: true });
      await expect(fileLink).toBeVisible({ timeout: 15_000 });
      await fileLink.click();

      await expectFileTabOpen(page, "target.ts");
      await expect(page.getByTestId("file-source-editor")).toBeVisible();
      await expect(page.getByLabel("Line 42, column 1")).toBeVisible();
      await expect(
        page.getByTestId("file-source-editor").locator(".cm-line", { hasText: "line42 = 42" }),
      ).toBeVisible();

      const sourceEditor = visibleFileEditor(page);
      await sourceEditor.click();
      await sourceEditor.press("ControlOrMeta+Home");
      await expect(page.getByLabel(/^Line 1, column \d+$/)).toBeVisible();

      await returnToAssistant(page, session.agentId);
      await expect(fileLink).toBeVisible();
      await fileLink.click();

      await expect(page.getByLabel("Line 42, column 1")).toBeVisible();
      await expect(
        page.getByTestId("file-source-editor").locator(".cm-line", { hasText: "line42 = 42" }),
      ).toBeVisible();
    } finally {
      await session.cleanup();
    }
  });

  test("opens an HTML line target as source", async ({ page }) => {
    const target = "plan.html:2";
    const session = await seedAgentWithFileLink({
      target,
      fileName: "plan.html",
      content: [
        "<!doctype html>",
        "<h1>Review this source line</h1>",
        '<script>document.body.textContent = "This HTML executed";</script>',
      ].join("\n"),
    });

    try {
      await openAgentRoute(page, session);
      await openAssistantInlinePath(page, target);

      await expectFileTabOpen(page, "plan.html");
      await expect(page.getByTestId("file-source-editor")).toBeVisible();
      await expect(page.getByLabel("Line 2, column 1")).toBeVisible();
      await expect(page.getByTestId("file-html-preview")).toHaveCount(0);
    } finally {
      await session.cleanup();
    }
  });
});

test.describe("Assistant link context menus and URL classification", () => {
  test("links in chat and file tabs offer file actions and reveal the file in Files", async ({
    page,
  }, testInfo) => {
    testInfo.setTimeout(180_000);
    const agent = await seedLinkedContextMenuFiles();
    try {
      await agent.client.waitForFinish(agent.agentId, 30_000);
      await page.addInitScript(() => {
        localStorage.setItem(
          "panel-state",
          JSON.stringify({ state: { explorerShowHiddenFiles: false }, version: 0 }),
        );
      });
      await openAgentRoute(page, agent);

      await replyLink(page, "the report").click({ button: "right" });
      await expectMenuItems(page, [
        "Open file",
        "Open to the side",
        "Reveal in Files",
        "Download",
        "Copy path",
        "Copy relative path",
      ]);
      await dismissMenu(page);

      await replyLink(page, "data folder").click({ button: "right" });
      await expectMenuItems(page, ["Reveal in Files", "Copy path", "Copy relative path"]);
      await dismissMenu(page);

      await replyLink(page, "website").click({ button: "right" });
      await expectMenuItems(page, ["Open in default browser", "Copy link"]);
      await dismissMenu(page);

      // A bare name is looked up while the menu is open; acting on one that matches nothing says so.
      await replyLink(page, "gone.md").click({ button: "right" });
      await linkMenu(page).getByRole("menuitem", { name: "Download" }).click();
      await expect(page.getByTestId("assistant-file-link-not-found-toast")).toContainText(
        "gone.md",
      );

      await replyLink(page, "the report").click({ button: "right" });
      await linkMenu(page).getByRole("menuitem", { name: "Reveal in Files" }).click();
      await expect(selectedTreeRow(page)).toContainText("report.csv");
      await expect(replyLink(page, "the report")).toBeVisible();

      // A hidden folder, a freshly expanded tree and a row far below the fold.
      await replyLink(page, "settings").click();
      const fileTab = page.getByTestId("workspace-tab-file_.config/nested/file-55.json").first();
      await expect(fileTab).toBeVisible();
      await fileTab.click({ button: "right" });
      const tabMenu = page.getByTestId("workspace-tab-context-file_.config/nested/file-55.json");
      await expect(tabMenu.getByRole("menuitem", { name: "Reveal in Files" })).toBeVisible();
      await expect(tabMenu.getByRole("menuitem", { name: "Copy relative path" })).toBeVisible();
      await tabMenu.getByRole("menuitem", { name: "Reveal in Files" }).click();
      await expect(selectedTreeRow(page)).toContainText("file-55.json");
      await expect(selectedTreeRow(page)).toBeInViewport();

      // The tree is already mounted and scrolled elsewhere. Command Center reveals the active tab.
      await page.getByTestId("file-explorer-tree-scroll").hover();
      await page.mouse.wheel(0, -100_000);
      await expect(selectedTreeRow(page)).not.toBeInViewport();
      const commandCenter = await openCommandCenter(page);
      await commandCenter.getByTestId("command-center-input").fill("Reveal in Files");
      await commandCenterSection(commandCenter, "Reveal in Files").click();
      await expect(selectedTreeRow(page)).toBeInViewport();
    } finally {
      await agent.cleanup();
    }
  });

  test("chat links classify internal, custom-scheme, and blocked URLs on web", async ({
    context,
    page,
  }, testInfo) => {
    testInfo.setTimeout(180_000);
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "unified-links-web-",
      title: "Unified chat links",
      initialPrompt: "Show mixed protocol links",
      featureValues: { mockAssistantResponse: UNIFIED_LINKS_REPLY },
    });
    try {
      await openAgentRoute(page, agent);

      const internalLink = replyLink(page, "general settings");
      await expect(internalLink).toBeVisible();
      await expect(internalLink).toHaveAttribute("href", "/settings/general");

      // Right-click menu labels match the unified link classification.
      await internalLink.click({ button: "right" });
      await expectMenuItems(page, ["Open in Paseo", "Copy link"]);
      await dismissMenu(page);

      const editorLink = replyLink(page, "editor link");
      await expect(editorLink).toBeVisible();
      await expect(editorLink).toHaveAttribute("href", "vscode://file/tmp/example.ts");
      await editorLink.click({ button: "right" });
      await expectMenuItems(page, ["Open in external app", "Copy link"]);
      await dismissMenu(page);

      // Blocked and unroutable links render as inert text, not anchors.
      const assistantMessage = page.getByTestId("assistant-message");
      await expect(assistantMessage).toContainText("blocked pairing");
      await expect(assistantMessage).toContainText("blocked script");
      await expect(replyLink(page, "blocked pairing")).toHaveCount(0);
      await expect(replyLink(page, "blocked script")).toHaveCount(0);

      // Middle-clicking an internal paseo:// link opens its SPA route in a new browser tab.
      const popupPromise = context.waitForEvent("page");
      await internalLink.click({ button: "middle" });
      const popup = await popupPromise;
      try {
        await expect(popup).toHaveURL(/\/settings\/general$/);
      } finally {
        await popup.close();
      }

      // Left-clicking an internal paseo:// link navigates inside Paseo without opening a new tab.
      const pagesBeforeClick = context.pages().length;
      await internalLink.click();
      await expect(page).toHaveURL(/\/settings\/general$/);
      expect(context.pages().length).toBe(pagesBeforeClick);
    } finally {
      await agent.cleanup();
    }
  });
});
