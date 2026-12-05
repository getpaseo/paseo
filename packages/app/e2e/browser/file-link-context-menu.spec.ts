import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test, type Page } from "../support/fixtures";
import { commandCenterSection, openCommandCenter } from "../support/helpers/command-center";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";

const REPLY = [
  "Read [the report](data/report.csv), the [settings](.config/nested/file-55.json),",
  "the [data folder](data) or the [website](https://example.test/docs).",
  "Nothing is at gone.md.",
].join(" ");

async function seedLinkedFiles() {
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "file-link-menu-",
    title: "File link actions",
    initialPrompt: "Show the links",
    featureValues: { mockAssistantResponse: REPLY },
  });
  await mkdir(path.join(agent.cwd, "data"), { recursive: true });
  await writeFile(path.join(agent.cwd, "data/report.csv"), "name,total\nalpha,1\n");
  await mkdir(path.join(agent.cwd, ".config/nested"), { recursive: true });
  // Enough siblings that the target row starts outside the tree's viewport.
  await Promise.all(
    Array.from({ length: 60 }, (_, index) =>
      writeFile(
        path.join(agent.cwd, `.config/nested/file-${String(index).padStart(2, "0")}.json`),
        "{}\n",
      ),
    ),
  );
  await agent.client.waitForFinish(agent.agentId, 30_000);
  return agent;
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

async function screenshot(page: Page, name: string) {
  await page.screenshot({
    path: test.info().outputPath(`${name}.png`),
    animations: "disabled",
  });
}

test("links in chat and file tabs offer file actions and reveal the file in Files", async ({
  page,
}, testInfo) => {
  testInfo.setTimeout(180_000);
  const agent = await seedLinkedFiles();
  try {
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
    await screenshot(page, "chat-file-link-menu");
    await dismissMenu(page);

    await replyLink(page, "data folder").click({ button: "right" });
    await expectMenuItems(page, ["Reveal in Files", "Copy path", "Copy relative path"]);
    await dismissMenu(page);

    await replyLink(page, "website").click({ button: "right" });
    await expectMenuItems(page, ["Open in default browser", "Copy link"]);
    await screenshot(page, "chat-web-link-menu");
    await dismissMenu(page);

    // A bare name is looked up while the menu is open; acting on one that matches nothing says so.
    await replyLink(page, "gone.md").click({ button: "right" });
    await linkMenu(page).getByRole("menuitem", { name: "Download" }).click();
    await expect(page.getByTestId("assistant-file-link-not-found-toast")).toContainText("gone.md");

    await replyLink(page, "the report").click({ button: "right" });
    await linkMenu(page).getByRole("menuitem", { name: "Reveal in Files" }).click();
    await expect(selectedTreeRow(page)).toContainText("report.csv");
    await expect(replyLink(page, "the report")).toBeVisible();
    await screenshot(page, "reveal-in-files-from-chat-link");

    // A hidden folder, a freshly expanded tree and a row far below the fold.
    await replyLink(page, "settings").click();
    const fileTab = page.getByTestId("workspace-tab-file_.config/nested/file-55.json").first();
    await expect(fileTab).toBeVisible();
    await fileTab.click({ button: "right" });
    const tabMenu = page.getByTestId("workspace-tab-context-file_.config/nested/file-55.json");
    await expect(tabMenu.getByRole("menuitem", { name: "Reveal in Files" })).toBeVisible();
    await expect(tabMenu.getByRole("menuitem", { name: "Copy relative path" })).toBeVisible();
    await screenshot(page, "file-tab-menu");
    await tabMenu.getByRole("menuitem", { name: "Reveal in Files" }).click();
    await expect(selectedTreeRow(page)).toContainText("file-55.json");
    await expect(selectedTreeRow(page)).toBeInViewport();
    await screenshot(page, "reveal-in-files-from-file-tab");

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

const UNIFIED_LINKS_REPLY = [
  "Open [general settings](paseo://settings/general),",
  "[editor link](vscode://file/tmp/example.ts),",
  "[blocked pairing](paseo://pair#offer=secret),",
  "or [blocked script](javascript:alert(1)).",
].join(" ");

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
    await page.addInitScript(() => {
      const opened: Array<{ url: string; target?: string; features?: string }> = [];
      (window as unknown as { __openedExternalUrls: typeof opened }).__openedExternalUrls = opened;
      const originalOpen = window.open.bind(window);
      window.open = ((url?: string | URL, target?: string, features?: string) => {
        opened.push({
          url: typeof url === "string" ? url : (url?.toString() ?? ""),
          target,
          features,
        });
        return null;
      }) as typeof window.open;
      (window as unknown as { __originalOpen: typeof originalOpen }).__originalOpen = originalOpen;
    });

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

    // Left-clicking a custom scheme hands off to the browser via window.open with noopener,noreferrer.
    await editorLink.click();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (
              window as unknown as {
                __openedExternalUrls: Array<{ url: string; target?: string; features?: string }>;
              }
            ).__openedExternalUrls,
        ),
      )
      .toEqual([
        {
          url: "vscode://file/tmp/example.ts",
          target: "_blank",
          features: "noopener,noreferrer",
        },
      ]);

    // Middle-clicking an internal paseo:// link opens its SPA route in a new browser tab.
    const popupPromise = context.waitForEvent("page");
    await internalLink.click({ button: "middle" });
    const popup = await popupPromise;
    try {
      await expect(popup).toHaveURL(/\/settings\/general$/);
    } finally {
      await popup.close();
    }

    // Left-clicking an internal paseo:// link navigates inside Paseo without calling window.open.
    await internalLink.click();
    await expect(page).toHaveURL(/\/settings\/general$/);
    const openedCount = await page.evaluate(
      () => (window as unknown as { __openedExternalUrls: unknown[] }).__openedExternalUrls.length,
    );
    expect(openedCount).toBe(1);
  } finally {
    await agent.cleanup();
  }
});
