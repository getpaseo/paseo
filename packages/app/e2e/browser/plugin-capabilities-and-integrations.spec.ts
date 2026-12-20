import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { stripTypeScriptTypes } from "node:module";
import path from "node:path";
import { chromium } from "@playwright/test";
import { expect, test, type Page } from "../support/fixtures";
import { gotoAppShell, openSettings } from "../support/helpers/app";
import { closeCommandCenter, openCommandCenter } from "../support/helpers/command-center";
import { approveClientPluginsInUi } from "../support/helpers/plugin-execution-approval";
import { copyPluginExample, withInstalledPreparedPlugins } from "../support/helpers/plugin-fixture";
import { withNavigationLifetimeProbe } from "../support/helpers/plugin-navigation-lifetime";
import { withNewWorkspaceIssuesExample } from "../support/helpers/plugin-new-workspace-items";
import {
  verifyCompactModelIcon,
  verifyExistingAgentModelIcon,
  verifyNewWorkspaceModelIcon,
  verifyProviderSettings,
  withProviderIconsJourney,
} from "../support/helpers/plugin-provider-icons";
import {
  activateList,
  closeDialogWithEscape,
  closeRecentDecisions,
  decisionList,
  expectInboxOpen,
  expectInboxOpenOn,
  expectSelection,
  expectSubmitted,
  findCommandCenterRow,
  focusDecisionPane,
  installShortcutsExampleOnTwoHosts,
  openHelpDialog,
  openRecentDecisions,
  searchField,
  SHORTCUTS_PLUGIN_NAME,
  showScreenOnHost,
  withShortcutsExample,
} from "../support/helpers/plugin-shortcuts";
import { runCommand } from "../support/helpers/plugin-sidebar-items";
import { seedWorkspace, type SeededWorkspace } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import { openSettingsSection } from "../support/helpers/settings";
import {
  openShortcutSettings,
  pressCapturedKeys,
  saveRebinding,
  shortcutRow,
  startRebinding,
} from "../support/helpers/shortcut-settings";
import {
  switchWorkspaceViaSidebar,
  waitForWorkspaceInSidebar,
} from "../support/helpers/workspace-ui";

// ---------------------------------------------------------------------------
// Clipboard fallback over plain HTTP
// ---------------------------------------------------------------------------

test("copies plugin text over plain HTTP without the Clipboard API", async () => {
  const clipboardText = "Paseo ✓ 中文\nsecond line";
  const clipboardModule = stripTypeScriptTypes(
    readFileSync(path.join(__dirname, "../../src/plugins/react-native/clipboard.web.ts"), "utf8"),
  );
  const server = createServer((request, response) => {
    if (request.url === "/clipboard.js") {
      response.writeHead(200, { "Content-Type": "text/javascript" }).end(clipboardModule);
      return;
    }

    response
      .writeHead(200, { "Content-Type": "text/html" })
      .end(
        [
          '<meta charset="utf-8">',
          '<button>Copy</button><textarea aria-label="Pasted text"></textarea><output></output>',
          '<script type="module">',
          'import { copyText } from "./clipboard.js";',
          'const button = document.querySelector("button");',
          'const status = document.querySelector("output");',
          'button.addEventListener("click", async () => {',
          `  try { await copyText(${JSON.stringify(clipboardText)}); status.textContent = "Copied"; }`,
          "  catch (error) { status.textContent = error.message; }",
          "});",
          'status.textContent = "Ready";',
          "</script>",
        ].join("\n"),
      );
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP address");

  const browser = await chromium.launch({
    executablePath: process.env.PASEO_TEST_CHROMIUM_PATH,
    args: ["--host-resolver-rules=MAP paseo-clipboard.test 127.0.0.1", "--no-proxy-server"],
  });
  try {
    const page = await browser.newPage();
    await page.goto(`http://paseo-clipboard.test:${address.port}`);
    await expect(page.locator("output")).toHaveText("Ready");
    expect(await page.evaluate(() => window.isSecureContext)).toBe(false);
    expect(await page.evaluate(() => typeof navigator.clipboard)).toBe("undefined");

    const copyButton = page.getByRole("button", { name: "Copy" });
    await copyButton.click();
    await expect(page.locator("output")).toHaveText("Copied");
    await expect(copyButton).toBeFocused();
    await expect(page.locator("textarea")).toHaveCount(1);

    const pastedText = page.getByRole("textbox", { name: "Pasted text" });
    await pastedText.focus();
    await pastedText.press("ControlOrMeta+v");
    await expect(pastedText).toHaveValue(clipboardText);
  } finally {
    await browser.close();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    });
  }
});

// ---------------------------------------------------------------------------
// Navigation lifetime
// ---------------------------------------------------------------------------

test("plugin clients survive browser Back/Forward and reload-then-Back, keep audio working, and tear down immediately on host removal", async ({
  page,
  withWorkspace,
}) => {
  test.setTimeout(120_000);
  await withNavigationLifetimeProbe(page, withWorkspace, async (probe) => {
    await test.step("opening a workspace starts the plugin once", async () => {
      await probe.openWorkspaceAndApprovePlugin();
      await probe.expectCounts({ starts: 1, stops: 0 });
    });

    await test.step("Back and Forward between workspace and Settings keeps the plugin running", async () => {
      await probe.openSettingsViaUi();
      await page.goBack();
      await expect(page).toHaveURL(new RegExp(`/workspace/${probe.workspaceId}$`));
      await page.goForward();
      await expect(page).toHaveURL(/\/settings\/general$/);
      await probe.expectCounts({ starts: 1, stops: 0 });
    });

    await test.step("playAudio keeps working after Back->Forward root remount", async () => {
      await probe.returnToWorkspaceFromSettings();
      await probe.expectSidebarItemVisible();
      await probe.openPluginSurface();
      await probe.playAudioAndExpectSuccess();
    });

    await test.step("reload followed by browser Back keeps the plugin running", async () => {
      await page.reload();
      await probe.expectCounts({ starts: 1, stops: 0 });
      await page.goBack();
      await expect(page).toHaveURL(new RegExp(`/workspace/${probe.workspaceId}$`));
      await probe.expectCounts({ starts: 1, stops: 0 });
      await probe.expectSidebarItemVisible();
    });

    await test.step("removing the host in Settings disposes the plugin immediately", async () => {
      await probe.removeHostInSettings();
      await probe.expectImmediateCounts({ starts: 1, stops: 1 });
      await probe.expectSidebarItemRemovedImmediately();
    });
  });
});

// ---------------------------------------------------------------------------
// New workspace items
// ---------------------------------------------------------------------------

for (const layout of [
  { name: "desktop", compact: false },
  { name: "compact", compact: true },
]) {
  test(`a plugin's New workspace item sets the branch and metadata on ${layout.name}`, async ({
    page,
  }) => {
    test.setTimeout(180_000);
    await withNewWorkspaceIssuesExample(page, { compact: layout.compact }, async (screen) => {
      await screen.chooseWorktree();
      await screen.chooseIssue("PAS-102 Crash on resume");
      const created = await screen.createWorkspace();
      expect(created.branch).toBe("pas-102-crash-on-resume");
      expect(created.metadata).toEqual({ "new-workspace-issues.issue": "PAS-102" });
    });
  });
}

test("a branch chosen while Local applies once the user switches to a new worktree", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await withNewWorkspaceIssuesExample(page, { compact: false }, async (screen) => {
    await screen.chooseIssue("PAS-101 Slow sidebar");
    await screen.chooseWorktree();
    const created = await screen.createWorkspace({ prompt: "" });
    expect(created.branch).toBe("pas-101-slow-sidebar");
    expect(created.metadata).toEqual({ "new-workspace-issues.issue": "PAS-101" });
  });
});

test("a plugin's branch applies when the project has no default base to branch off", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await withNewWorkspaceIssuesExample(
    page,
    { compact: false, detachedHead: true },
    async (screen) => {
      await screen.chooseWorktree();
      await screen.chooseIssue("PAS-101 Slow sidebar");
      const created = await screen.createWorkspace();
      expect(created.branch).toBe("pas-101-slow-sidebar");
    },
  );
});

test("a branch and metadata chosen for one project are not sent for another", async ({ page }) => {
  test.setTimeout(180_000);
  await withNewWorkspaceIssuesExample(
    page,
    { compact: false, otherProject: true },
    async (screen) => {
      await screen.chooseWorktree();
      await screen.chooseIssue("PAS-101 Slow sidebar");
      await screen.switchToOtherProject();
      const created = await screen.createWorkspace();
      expect(created.branch).not.toBe("pas-101-slow-sidebar");
      expect(created.metadata ?? {}).toEqual({});
    },
  );
});

test("an item's Issue list does not keep the previous project's results after a project switch", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await withNewWorkspaceIssuesExample(
    page,
    { compact: false, otherProject: true, searchesByProject: true },
    async (screen) => {
      await screen.openIssueList();
      await screen.expectIssueListText(`Issue of ${screen.firstProjectName}`, true);
      await screen.closeIssueList();
      await screen.switchToOtherProject();
      await screen.openIssueList();
      await screen.expectIssueListText(`Issue of ${screen.firstProjectName}`, false);
    },
  );
});

test("an isolation set from a mount effect is remembered like a pick", async ({ page }) => {
  test.setTimeout(180_000);
  await withNewWorkspaceIssuesExample(
    page,
    { compact: false, setsOnMount: true },
    async (screen) => {
      await screen.expectIsolation("worktree");
      await screen.reopenWithoutPlugin();
      await screen.expectIsolation("worktree");
    },
  );
});

test("an item can set the branch and metadata from its mount effect", async ({ page }) => {
  test.setTimeout(180_000);
  await withNewWorkspaceIssuesExample(
    page,
    { compact: false, setsOnMount: true },
    async (screen) => {
      await screen.expectIsolation("worktree");
      const created = await screen.createWorkspace();
      expect(created.branch).toBe("set-on-mount");
      expect(created.metadata).toEqual({ "new-workspace-issues.issue": "ON-MOUNT" });
    },
  );
});

// ---------------------------------------------------------------------------
// Provider icons
// ---------------------------------------------------------------------------

test("plugin provider icons follow the model through settings and wide and compact composers", async ({
  page,
}) => {
  await withProviderIconsJourney(page, async (providerIcons) => {
    await verifyProviderSettings(providerIcons);
    await verifyNewWorkspaceModelIcon(providerIcons);
    await verifyCompactModelIcon(providerIcons);
    await verifyExistingAgentModelIcon(providerIcons);
  });
});

// ---------------------------------------------------------------------------
// Shortcuts
// ---------------------------------------------------------------------------

// Linux Chromium is not mac: the example's Mod+Shift+I is Ctrl+Shift+I here.
test("the shortcuts example keys open its screen, move the active list and submit the focused pane", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await withShortcutsExample(page, async (example) => {
    await test.step("Ctrl+Shift+I opens the Inbox from a workspace", async () => {
      await page.keyboard.press("Control+Shift+I");
      await expectInboxOpen(page);
      await expectSelection(page, "Open", "Approve the migration");
    });

    await test.step("J moves the active list only", async () => {
      await page.keyboard.press("j");
      await expectSelection(page, "Open", "Merge the docs");

      await activateList(page, "Done");
      await page.keyboard.press("j");
      await expectSelection(page, "Done", "Rename the CLI");
      await expectSelection(page, "Open", "Merge the docs");
    });

    await test.step("typing j in the search field types it", async () => {
      await searchField(page).click();
      await page.keyboard.press("j");
      await expect(searchField(page)).toHaveValue("j");
      await expectSelection(page, "Done", "Rename the CLI");
      await searchField(page).fill("");
    });

    await test.step("a dialog over the list stops K, and closing it gives K back", async () => {
      const dialog = await openHelpDialog(page);
      await page.keyboard.press("k");
      await expectSelection(page, "Done", "Rename the CLI");
      await closeDialogWithEscape(page, dialog);

      await page.keyboard.press("k");
      await expectSelection(page, "Done", "Pick a logo");
    });

    await test.step("a popover over the list takes J, and closing it gives J back", async () => {
      await openRecentDecisions(page);
      await page.keyboard.press("j");
      await expectSelection(page, "Recent", "Open the beta");
      await expectSelection(page, "Done", "Pick a logo");
      await closeRecentDecisions(page);

      await page.keyboard.press("j");
      await expectSelection(page, "Done", "Rename the CLI");
    });

    await test.step("the Next decision row in the Command Center moves the active list", async () => {
      await activateList(page, "Open");
      await (await findCommandCenterRow(page, "Next decision")).click();
      await expectSelection(page, "Open", "Ship the release");
    });

    await test.step("the Command Center row and the popover badge show the keys", async () => {
      const row = await findCommandCenterRow(page, "Open Inbox");
      await expect(row).toContainText("Ctrl+Shift+I");
      await closeCommandCenter(page);

      await openRecentDecisions(page);
      await expect(page.getByRole("button", { name: /^Open Inbox/ })).toContainText("Ctrl+Shift+I");
      await closeRecentDecisions(page);
    });

    await test.step("Ctrl+Enter submits the decision in the focused pane only", async () => {
      await example.openWorkspace();
      await runCommand(page, "Compare decisions");
      await expectSubmitted(page, "Approve the migration", false);
      await expectSubmitted(page, "Ship the release", false);

      await focusDecisionPane(page, "Ship the release");
      await page.keyboard.press("Control+Enter");
      await expectSubmitted(page, "Ship the release", true);
      await expectSubmitted(page, "Approve the migration", false);

      await focusDecisionPane(page, "Approve the migration");
      await page.keyboard.press("Control+Enter");
      await expectSubmitted(page, "Approve the migration", true);
    });

    await test.step("Settings lists the actions under the plugin's name, and a new key replaces the old", async () => {
      await openShortcutSettings(page);
      await expect(page.getByText(SHORTCUTS_PLUGIN_NAME, { exact: true })).toBeVisible();
      await expect(shortcutRow(page, "Open Inbox")).toContainText("Ctrl+Shift+I");
      await expect(shortcutRow(page, "Next decision")).toContainText("J");

      await startRebinding(page, "Open Inbox");
      await pressCapturedKeys(page, "Control+Shift+U");
      await saveRebinding(page, "Open Inbox");
      await expect(shortcutRow(page, "Open Inbox")).toContainText("Ctrl+Shift+U");

      await page.keyboard.press("Control+Shift+U");
      await expectInboxOpen(page);

      const row = await findCommandCenterRow(page, "Open Inbox");
      await expect(row).toContainText("Ctrl+Shift+U");
      await closeCommandCenter(page);
    });
  });
});

test("a plugin on two hosts has one Settings row and keeps its shortcut when one host goes offline", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const hosts = await installShortcutsExampleOnTwoHosts(page);
  try {
    await test.step("Settings lists each action once", async () => {
      await openSettings(page);
      await openSettingsSection(page, "shortcuts");
      await expect(shortcutRow(page, "Open Inbox")).toHaveCount(1);
      await expect(shortcutRow(page, "Next decision")).toHaveCount(1);
    });

    await test.step("Ctrl+Shift+I opens the Inbox, and the user moves it to Secondary", async () => {
      await page.keyboard.press("Control+Shift+I");
      await expect(decisionList(page, "Open")).toBeVisible();
      await showScreenOnHost(page, "Secondary");
      await expectInboxOpenOn(page, hosts.secondaryServerId);
    });

    await test.step("with Secondary offline, Ctrl+Shift+I opens the Inbox on Primary", async () => {
      await hosts.disconnectSecondary();
      await page.keyboard.press("Control+Shift+I");
      await expectInboxOpenOn(page, hosts.primaryServerId);
    });
  } finally {
    await hosts.close();
  }
});

// ---------------------------------------------------------------------------
// Subscriptions
// ---------------------------------------------------------------------------

async function runCommandFromCenter(page: Page, title: string): Promise<void> {
  const panel = await openCommandCenter(page);
  await panel.getByTestId("command-center-input").fill(title);
  await panel.getByRole("button", { name: title, exact: true }).click();
  await expect(panel).not.toBeVisible();
}

/** Installs a plugin example, opens a seeded workspace, and runs `exercise` against them. */
async function withSubscriptionExample(
  page: Page,
  example: { name: string; id: string },
  exercise: (workspace: SeededWorkspace) => Promise<void>,
): Promise<void> {
  const copy = await copyPluginExample(example.name);
  const workspace = await seedWorkspace({ repoPrefix: `${example.name}-` });
  try {
    await withInstalledPreparedPlugins(
      [{ id: example.id, directory: copy.directory }],
      async () => {
        await page.setViewportSize({ width: 1280, height: 800 });
        await gotoAppShell(page);
        await approveClientPluginsInUi(page, [example.id]);
        const target = { serverId: getServerId(), workspaceId: workspace.workspaceId };
        await waitForWorkspaceInSidebar(page, target);
        await switchWorkspaceViaSidebar({ page, ...target });
        await exercise(workspace);
      },
    );
  } finally {
    await workspace.cleanup();
    await copy.cleanup();
  }
}

test.describe("plugin subscriptions", () => {
  test.describe.configure({ timeout: 180_000 });

  test("a panel follows events the daemon pushes as files change", async ({ page }) => {
    await withSubscriptionExample(
      page,
      { name: "diff-watch", id: "diff-watch" },
      async (workspace) => {
        await runCommandFromCenter(page, "Open live changes");
        await expect(page.getByText("No changes", { exact: true })).toBeVisible();

        await writeFile(path.join(workspace.repoPath, "pushed.txt"), "from the test\n");
        await expect(page.getByText("1 file changed", { exact: true })).toBeVisible();
        await expect(page.getByText("pushed.txt", { exact: true })).toBeVisible();
      },
    );
  });

  test("a panel plays streamed bytes and sends bytes back", async ({ page }) => {
    await withSubscriptionExample(page, { name: "media-stream", id: "media-stream" }, async () => {
      await runCommandFromCenter(page, "Open media stream");
      await expect(page.getByText("live", { exact: true })).toBeVisible();
      await expect(page.getByText(/^[1-9]\d* video frames/)).toBeVisible();

      await page.getByRole("button", { name: "Send this frame back", exact: true }).click();
      await expect(
        page.getByText(/^The daemon received [1-9]\d* bytes, sha256 [0-9a-f]{12}$/),
      ).toBeVisible();
    });
  });
});
