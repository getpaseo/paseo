import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ACP_PROVIDER_ICON_SVGS } from "../../src/assets/acp-provider-icons";
import { buildHostWorkspaceRoute } from "../../src/utils/host-routes";
import { expect, test, type Page } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { expectExplorerEntryVisible, expectFileTabOpen } from "../support/helpers/file-explorer";
import { runWorkspaceActionFromCommandCenter } from "../support/helpers/command-center-workspace-actions";
import { clickNewTerminal, gotoWorkspace } from "../support/helpers/launcher";
import { openNewWorkspaceComposer } from "../support/helpers/new-workspace";
import { openLaunchMenu } from "../support/helpers/new-workspace-launch";
import { renameModalInput, renameModalSubmit } from "../support/helpers/rename";
import { seedWorkspace } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import { selectWorkspaceInSidebar } from "../support/helpers/sidebar";
import { TerminalE2EHarness } from "../support/helpers/terminal-dsl";
import { getTerminalBufferText } from "../support/helpers/terminal-perf";
import {
  installTerminalRenderProbe,
  readTerminalRenderProbe,
  resetTerminalRenderProbe,
} from "../support/helpers/terminal-probes";
import { waitForSidebarHydration } from "../support/helpers/workspace-ui";

// Harmless commands: the profile journey opens the launch menu without launching them.
test.use({
  e2eDaemonConfig: {
    version: 1,
    daemon: {
      terminalProfiles: [
        { id: "antigravity", name: "Antigravity artwork", command: "/bin/sh", icon: "agy" },
        { id: "cursor", name: "Cursor artwork", command: "/bin/sh", icon: "cursor" },
        { id: "unknown", name: "Unknown artwork", command: "/bin/sh", icon: "unknown-icon" },
      ],
    },
  },
});

// Reports each activity state when the test drops the matching trigger file.
const ACTIVITY_REPORTER_SCRIPT = `
const fs = require("node:fs");
const path = require("node:path");
const triggerDir = process.argv[1];

async function main() {
  for (const state of ["running", "idle", "needs-input"]) {
    while (!fs.existsSync(path.join(triggerDir, state))) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const response = await fetch(process.env.PASEO_TERMINAL_ACTIVITY_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        terminalId: process.env.PASEO_TERMINAL_ID,
        token: process.env.PASEO_ACTIVITY_TOKEN,
        state,
      }),
    });
    if (!response.ok) throw new Error("Activity report failed: " + response.status);
  }
}

main().catch((error) => console.error(error.stack ?? error));
setInterval(() => {}, 1000);
`;

const ACTIVITY_STEPS = [
  { report: "running", daemonState: "working", attention: null, tabStatus: "running" },
  { report: "idle", daemonState: "idle", attention: "finished", tabStatus: "attention" },
  {
    report: "needs-input",
    daemonState: "idle",
    attention: "needs_input",
    tabStatus: "needs_input",
  },
] as const;

interface TerminalSize {
  rows: number;
  cols: number;
}

function visibleTerminal(page: Page) {
  return page.getByTestId("terminal-surface").filter({ visible: true });
}

function terminalTab(page: Page, terminalId: string) {
  // Terminal tab chips have no tab role; their persistent identity survives title loading.
  return page.getByTestId(`workspace-tab-terminal_${terminalId}`).filter({ visible: true }).first();
}

async function listTerminalIds(harness: TerminalE2EHarness): Promise<string[]> {
  const listed = await harness.client.listTerminals(harness.tempRepo.path, undefined, {
    workspaceId: harness.workspaceId,
  });
  return listed.terminals.map((terminal) => terminal.id);
}

/** Opens a terminal from the New tab menu and returns the id the daemon gave it. */
async function openNewTerminal(page: Page, harness: TerminalE2EHarness): Promise<string> {
  const known = new Set(await listTerminalIds(harness));
  await clickNewTerminal(page);
  const created = async () => (await listTerminalIds(harness)).filter((id) => !known.has(id));
  await expect.poll(async () => (await created()).length, { timeout: 15_000 }).toBe(1);
  return (await created())[0]!;
}

async function expectBufferLine(page: Page, line: string): Promise<void> {
  // A whole line, so the echo of the command that prints it cannot satisfy the wait.
  await expect
    .poll(async () => (await getTerminalBufferText(page)).split("\n"), { timeout: 10_000 })
    .toContain(line);
}

async function countRowsWithoutTilde(page: Page): Promise<number> {
  const lines = (await getTerminalBufferText(page)).split("\n");
  const tildeRows = lines.filter((line) => line.startsWith("~")).length;
  return (await readRenderedSize(page)).rows - tildeRows;
}

// An empty buffer shows `~` on every row but the first and the command line, so the count
// matches only when the PTY and xterm agree on the height.
async function expectVimToFillTerminal(page: Page) {
  await expect.poll(() => countRowsWithoutTilde(page)).toBe(2);
}

async function renameTerminalTab(page: Page, terminalId: string, title: string) {
  await terminalTab(page, terminalId).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Rename", exact: true }).click();
  const modal = `workspace-tab-rename-modal-terminal-${terminalId}`;
  await renameModalInput(page, modal).fill(title);
  await renameModalSubmit(page, modal).click();
  await expect(renameModalInput(page, modal)).toHaveCount(0);
  await expect(terminalTab(page, terminalId)).toHaveText(title);
}

/** Records every text the tab shows from the next document load on, to catch a brief default. */
async function recordRestoredTabText(page: Page, terminalId: string) {
  await page.addInitScript((id) => {
    const samples: string[] = [];
    Object.assign(window, { terminalTitleSamples: samples });
    new MutationObserver(() => {
      const tab = document.querySelector(`[data-testid="workspace-tab-terminal_${id}"]`);
      if (!tab) return;
      const text = (tab.textContent ?? "").trim();
      if (samples.at(-1) !== text) samples.push(text);
    }).observe(document, { subtree: true, childList: true, characterData: true });
  }, terminalId);
}

async function expectRestoredTitle(page: Page, terminalId: string, title: string) {
  await expect(terminalTab(page, terminalId)).toHaveText(title, { timeout: 30_000 });
  const samples = await page.evaluate(
    () => (window as unknown as { terminalTitleSamples: string[] }).terminalTitleSamples,
  );
  expect(samples).toContain(title);
  expect(samples).not.toContain("Terminal");
}

async function expectTabStatus(page: Page, terminalId: string, status: string) {
  await expect(
    terminalTab(page, terminalId).locator(`[data-status-bucket="${status}"]`),
  ).toBeVisible({ timeout: 15_000 });
}

/**
 * Headless Chromium never blurs, so stub what `useAppActivelyVisible` reads: `document.hasFocus()`
 * and the window focus/blur events. The daemon, socket, terminal and app code stay real.
 */
async function setWindowFocused(page: Page, focused: boolean): Promise<void> {
  await page.evaluate((isFocused) => {
    Object.defineProperty(document, "hasFocus", { configurable: true, value: () => isFocused });
    window.dispatchEvent(new Event(isFocused ? "focus" : "blur"));
  }, focused);
}

async function readRenderedSize(page: Page): Promise<TerminalSize> {
  return page.evaluate(() => {
    const terminal = window.__paseoTerminal!;
    return { rows: terminal.rows, cols: terminal.cols };
  });
}

/** The last `<label>=rows cols=` report the PTY printed, read from the daemon. */
async function readPtySize(
  harness: TerminalE2EHarness,
  terminalId: string,
): Promise<TerminalSize | null> {
  const capture = await harness.client.captureTerminal(terminalId, { stripAnsi: true });
  const last = [...capture.lines.join("\n").matchAll(/SIZE\d*=(\d+) (\d+)=/g)].at(-1);
  return last ? { rows: Number(last[1]), cols: Number(last[2]) } : null;
}

/**
 * A terminal opened while the window is unfocused must still claim its PTY size once focus
 * returns. The PTY is only resized by an explicit client claim, and a claim made while the app
 * was not actively visible used to be dropped without a retry, leaving the PTY at 80x24.
 * Every check asks the PTY through the daemon: typing in the pane would claim the size and mask it.
 */
async function openTerminalWhileBlurredAndExpectClaim(page: Page, harness: TerminalE2EHarness) {
  await setWindowFocused(page, false);
  const terminalId = await openNewTerminal(page, harness);
  await expect(page.getByTestId("terminal-surface")).toHaveCount(2);
  // Run the whole mount-time refit ladder, which reaches 2s, while the window is still blurred.
  await page.clock.runFor(2_500);

  await harness.client.subscribeTerminal(terminalId);
  harness.client.sendTerminalInput(terminalId, {
    type: "input",
    data: 'echo "SIZE0=$(stty size)="\n',
  });
  await expect
    .poll(() => readPtySize(harness, terminalId), { timeout: 15_000 })
    .toEqual({ rows: 24, cols: 80 });

  await setWindowFocused(page, true);
  const rendered = await readRenderedSize(page);
  expect(rendered.cols).toBeGreaterThan(80);
  let probe = 1;
  await expect
    .poll(
      () => {
        harness.client.sendTerminalInput(terminalId, {
          type: "input",
          data: `echo "SIZE${probe++}=$(stty size)="\n`,
        });
        return readPtySize(harness, terminalId);
      },
      { timeout: 15_000, intervals: [100, 250, 500] },
    )
    .toEqual(rendered);
  return terminalId;
}

/**
 * Splitting down moves focus to the new pane at the moment this terminal shrinks. xterm follows
 * immediately, which hides the bug: the PTY has to follow without being clicked back into focus.
 */
async function splitDownAndExpectPtyToFollow(
  page: Page,
  harness: TerminalE2EHarness,
  terminalId: string,
) {
  await visibleTerminal(page).click();
  await visibleTerminal(page).pressSequentially(
    'while true; do echo "SIZE=$(stty size)="; sleep 0.3; done\n',
  );
  const before = await readRenderedSize(page);
  await expect.poll(async () => (await readPtySize(harness, terminalId))?.rows).toBe(before.rows);

  await runWorkspaceActionFromCommandCenter(page, "Split pane down");

  await expect.poll(async () => (await readRenderedSize(page)).rows).toBeLessThan(before.rows);
  await expect
    .poll(async () => {
      const rendered = await readRenderedSize(page);
      const pty = await readPtySize(harness, terminalId);
      return pty?.rows === rendered.rows;
    })
    .toBe(true);
}

async function followPrintedPath(page: Page, harness: TerminalE2EHarness, target: string) {
  const terminal = await harness.createTerminal({
    name: path.basename(target),
    command: "bash",
    args: ["--noprofile", "--norc", "-c", 'printf "%s\\n" "$1"; exec cat', "bash", target],
  });
  await harness.openTerminal(page, { terminalId: terminal.id });
  await expect.poll(() => getTerminalBufferText(page), { timeout: 10_000 }).toContain(target);

  // Xterm links are canvas targets. The path starts in the first cell of the first row.
  const screen = visibleTerminal(page).locator(".xterm-screen");
  await screen.hover({ position: { x: 4, y: 4 } });
  await expect(page.locator(".xterm-cursor-pointer").filter({ visible: true })).toBeVisible();
  await screen.click({ position: { x: 4, y: 4 }, modifiers: ["ControlOrMeta"] });
}

async function expectBundledArtwork(page: Page, name: string, artwork: string) {
  const icon = page.getByRole("menuitem", { name: new RegExp(`^${name} artwork`) }).locator("svg");
  await expect(icon).toBeVisible();
  const expectedPaths = await page.evaluate((xml) => {
    const parsed = new DOMParser().parseFromString(xml, "image/svg+xml");
    return Array.from(parsed.querySelectorAll("path"), (node) => node.getAttribute("d")!);
  }, artwork);
  await expect(icon.locator("path")).toHaveCount(expectedPaths.length);
  for (const [index, expected] of expectedPaths.entries()) {
    await expect(icon.locator("path").nth(index)).toHaveAttribute("d", expected);
  }
}

test.describe("Workspace terminals", () => {
  let harness: TerminalE2EHarness;

  test.beforeEach(async () => {
    harness = await TerminalE2EHarness.create({ tempPrefix: "terminal-workspace-" });
  });

  test.afterEach(async () => {
    for (const terminalId of await listTerminalIds(harness)) {
      await harness.killTerminal(terminalId);
    }
    await harness.cleanup();
  });

  test("a terminal tab keeps its name across restores", async ({ page }) => {
    const other = await harness.createOtherWorkspace();
    const title = "My named terminal";
    await gotoWorkspace(page, harness.workspaceId);
    const namedId = await openNewTerminal(page, harness);

    await test.step("rename the terminal from its tab menu", async () => {
      await renameTerminalTab(page, namedId, title);
      await recordRestoredTabText(page, namedId);
    });

    await test.step("reload with the terminal tab restored", async () => {
      await page.reload();
      await expectRestoredTitle(page, namedId, title);
    });

    await test.step("first workspace visit in a fresh page session", async () => {
      await gotoWorkspace(page, other.workspaceId);
      await selectWorkspaceInSidebar(page, harness.workspaceId);
      await expectRestoredTitle(page, namedId, title);
    });

    await test.step("return to the workspace with its titles already loaded", async () => {
      await selectWorkspaceInSidebar(page, other.workspaceId);
      await selectWorkspaceInSidebar(page, harness.workspaceId);
      await expectRestoredTitle(page, namedId, title);
    });
  });

  test("a background terminal's tab shows its activity until focused", async ({ page }) => {
    const triggerDir = path.join(harness.tempRepo.path, ".activity-triggers");
    await mkdir(triggerDir);
    const source = await harness.createTerminal({
      name: "activity-source",
      command: process.execPath,
      args: ["-e", ACTIVITY_REPORTER_SCRIPT, triggerDir],
    });
    await harness.openTerminal(page, { terminalId: source.id });
    await openNewTerminal(page, harness);

    for (const activity of ACTIVITY_STEPS) {
      await test.step(`background terminal reports ${activity.report}`, async () => {
        await writeFile(path.join(triggerDir, activity.report), "");
        await harness.waitForTerminalActivity({
          terminalId: source.id,
          state: activity.daemonState,
          attentionReason: activity.attention,
          timeoutMs: 15_000,
        });
        await expectTabStatus(page, source.id, activity.tabStatus);
      });
    }

    await test.step("focusing the terminal clears its status", async () => {
      await terminalTab(page, source.id).click();
      await harness.waitForTerminalActivity({
        terminalId: source.id,
        state: "idle",
        attentionReason: null,
        timeoutMs: 15_000,
      });
      await expectTabStatus(page, source.id, "none");
    });
  });

  test("the PTY follows its pane through blurred creation and a split", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    // Lets the test run the refit ladder on demand; time otherwise passes normally.
    await page.clock.install();
    await page.goto(buildHostWorkspaceRoute(getServerId(), harness.workspaceId));
    await openNewTerminal(page, harness);
    await expect(visibleTerminal(page)).toBeVisible({ timeout: 30_000 });

    const terminalId =
      await test.step("a terminal opened while blurred claims its size on focus", () =>
        openTerminalWhileBlurredAndExpectClaim(page, harness));

    await test.step("output keeps arriving after the window loses and regains focus", async () => {
      await setWindowFocused(page, false);
      await setWindowFocused(page, true);
      harness.client.sendTerminalInput(terminalId, {
        type: "input",
        data: 'printf "\\nOUTPUT_AFTER_FOCUS\\n"\n',
      });
      await expectBufferLine(page, "OUTPUT_AFTER_FOCUS");
    });

    await test.step("splitting the pane down resizes the unfocused terminal's PTY", () =>
      splitDownAndExpectPtyToFollow(page, harness, terminalId));
  });

  test("full-screen programs take the whole terminal and give the normal screen back", async ({
    page,
  }) => {
    await installTerminalRenderProbe(page);
    await page.setViewportSize({ width: 1280, height: 900 });
    const terminal = await harness.createTerminal({ name: "full-screen" });
    await harness.openTerminal(page, { terminalId: terminal.id });
    const input = visibleTerminal(page);

    await test.step("fill the scrollback", async () => {
      await input.pressSequentially("for i in $(seq 1 80); do echo HISTORY_$i; done\n");
      await expectBufferLine(page, "HISTORY_80");
    });

    await test.step("leaving the alternate screen restores history without a replay", async () => {
      await resetTerminalRenderProbe(page);
      await input.pressSequentially(
        "printf '\\033[?1049h\\033[2J\\033[HALT_SCREEN_TOP\\n'; sleep 0.25; printf '\\033[?1049l'; echo AFTER_ALT\n",
      );
      await expectBufferLine(page, "AFTER_ALT");
      await expectBufferLine(page, "HISTORY_1");
      await expectBufferLine(page, "HISTORY_80");
      const probe = await readTerminalRenderProbe(page);
      expect(probe.altEnterWrites).toBeGreaterThan(0);
      expect(probe.altExitWrites).toBeGreaterThan(0);
      expect(probe.setCount, "the terminal instance should not be replaced").toBe(0);
      expect(probe.unsetCount, "the terminal instance should not be unset").toBe(0);
      expect(probe.resetWrites, "leaving should not replay a snapshot reset").toBe(0);
    });

    await test.step("vim draws every row of the terminal", async () => {
      await input.pressSequentially("vim -Nu NONE -n\n");
      await expectVimToFillTerminal(page);
      await expect(visibleTerminal(page)).toHaveCount(1);
    });

    await test.step("quitting vim gives the history back", async () => {
      await input.pressSequentially(":q!\n");
      await expectBufferLine(page, "HISTORY_80");
    });
  });

  test("printed paths open files, reveal folders and stop at outside folders", async ({ page }) => {
    const outside = await mkdtemp(path.join(tmpdir(), "terminal-folder-"));
    const outsideFile = path.join(outside, "note.txt");
    await writeFile(outsideFile, "Outside file contents");
    const inside = await mkdtemp(path.join(harness.tempRepo.path, "inside-"));
    await writeFile(path.join(inside, "nested-note.txt"), "Inside file contents");
    try {
      await test.step("a folder outside the workspace is refused", async () => {
        await followPrintedPath(page, harness, outside);
        await expect(
          page.getByText(`${outside} is outside this workspace`, { exact: true }),
        ).toBeVisible();
      });

      await test.step("a folder inside the workspace is revealed in Files", async () => {
        await followPrintedPath(page, harness, inside);
        await expectExplorerEntryVisible(page, "nested-note.txt");
      });

      // Last: the file opens beside the terminal, leaving two panes on screen.
      await test.step("a file outside the workspace opens in a tab", async () => {
        await followPrintedPath(page, harness, outsideFile);
        await expectFileTabOpen(page, outsideFile);
        await expect(page.getByText("Outside file contents", { exact: true })).toBeVisible();
      });
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });
});

test("terminal profiles show bundled artwork while unknown icons keep the Bot fallback", async ({
  page,
}) => {
  const workspace = await seedWorkspace({ repoPrefix: "terminal-icons-" });
  try {
    await gotoAppShell(page);
    await waitForSidebarHydration(page);
    await openNewWorkspaceComposer(page, {
      projectKey: workspace.projectKey,
      projectDisplayName: workspace.projectDisplayName,
    });
    await openLaunchMenu(page);
    await expectBundledArtwork(page, "Antigravity", ACP_PROVIDER_ICON_SVGS.agy);
    await expectBundledArtwork(page, "Cursor", ACP_PROVIDER_ICON_SVGS.cursor);
    const unknown = page.getByRole("menuitem", { name: /^Unknown artwork/ }).locator("svg");
    await expect(unknown.locator('path[d="M12 8V4H8"]')).toHaveCount(1);
  } finally {
    await workspace.cleanup();
  }
});
