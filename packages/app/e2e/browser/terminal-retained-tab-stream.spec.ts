import { buildHostAgentDetailRoute } from "@/utils/host-routes";
import { createIdleAgent } from "../support/helpers/archive-tab";
import { expectComposerText } from "../support/helpers/composer";
import { getServerId } from "../support/helpers/server-id";
import type { Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import {
  expectTerminalCursor,
  getTerminalBufferText,
  waitForTerminalContent,
} from "../support/helpers/terminal-perf";
import { TerminalE2EHarness } from "../support/helpers/terminal-dsl";
import { closeCommandCenter, focusCommandCenterTab } from "../support/helpers/command-center";

interface AttachOverlayProbeWindow extends Window {
  __terminalAttachOverlaySeen?: boolean;
  __terminalAttachOverlayObserver?: MutationObserver;
}

async function watchForTerminalAttachOverlay(page: Page): Promise<void> {
  await page.evaluate(() => {
    const win = window as AttachOverlayProbeWindow;
    win.__terminalAttachOverlaySeen = false;
    win.__terminalAttachOverlayObserver?.disconnect();
    win.__terminalAttachOverlayObserver = new MutationObserver(() => {
      if (document.querySelector('[data-testid="terminal-attach-loading"]')) {
        win.__terminalAttachOverlaySeen = true;
      }
    });
    win.__terminalAttachOverlayObserver.observe(document.body, {
      childList: true,
      subtree: true,
    });
  });
}

async function terminalAttachOverlayWasSeen(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const win = window as AttachOverlayProbeWindow;
    win.__terminalAttachOverlayObserver?.disconnect();
    return win.__terminalAttachOverlaySeen === true;
  });
}

const SCROLLBACK_LIMIT = 10_000;
// libghostty-vt prunes scrollback a memory page at a time, so a full 10k buffer keeps >= 9,500 lines
// (matching packages/server/src/terminal/headless-terminal.test.ts).
const GHOSTTY_RETAINED_FLOOR = 9_500;
const HISTORY_PAYLOAD_PATTERN =
  /history-(\d{4,5})界🙂 payload-abcdefghijklmnopqrstuvwxyz0123456789/g;

async function readRestoredHistory(
  page: Page,
  markers: readonly string[],
): Promise<{
  text: string;
  rows: number;
  markerStyles: Array<{ marker: string; isRedPalette: boolean }>;
}> {
  return page.evaluate((targetMarkers) => {
    const term = (
      window as Window & {
        __paseoTerminal?: {
          rows: number;
          buffer: {
            active: {
              length: number;
              getLine: (index: number) => {
                translateToString: (trim: boolean) => string;
                getCell: (col: number) =>
                  | {
                      isFgPalette: () => boolean;
                      getFgColor: () => number;
                    }
                  | undefined;
              } | null;
            };
          };
        };
      }
    ).__paseoTerminal;
    if (!term) {
      throw new Error("__paseoTerminal not available");
    }
    const buffer = term.buffer.active;
    const lines: string[] = [];
    const markerStylesByMarker = new Map<string, { isRedPalette: boolean }>();
    for (let i = 0; i < buffer.length; i++) {
      const line = buffer.getLine(i);
      if (!line) {
        continue;
      }
      const text = line.translateToString(true);
      lines.push(text);
      for (const marker of targetMarkers) {
        if (text.includes(marker)) {
          const cell = line.getCell(0);
          markerStylesByMarker.set(marker, {
            isRedPalette: Boolean(cell?.isFgPalette() && cell.getFgColor() === 1),
          });
        }
      }
    }
    return {
      text: lines.join("\n"),
      rows: term.rows,
      markerStyles: targetMarkers.map((marker) => ({
        marker,
        isRedPalette: markerStylesByMarker.get(marker)?.isRedPalette ?? false,
      })),
    };
  }, markers);
}

test.describe("retained terminal tab streams", () => {
  let harness: TerminalE2EHarness;

  test.beforeEach(async () => {
    harness = await TerminalE2EHarness.create({ tempPrefix: "terminal-retained-tab-stream-" });
  });

  test.afterEach(async () => {
    await harness.cleanup();
  });

  test("switching back to a retained terminal does not reattach its stream", async ({ page }) => {
    const first = await harness.createTerminal({ name: "retained-first" });
    const second = await harness.createTerminal({ name: "retained-second" });

    await harness.openTerminal(page, { terminalId: first.id });
    const secondTab = page.getByTestId(`workspace-tab-terminal_${second.id}`).first();
    await secondTab.click();
    await expect(page.getByTestId("terminal-attach-loading")).toBeHidden({ timeout: 10_000 });

    await watchForTerminalAttachOverlay(page);
    await page.getByTestId(`workspace-tab-terminal_${first.id}`).first().click();
    await expect(page.getByTestId("terminal-surface").filter({ visible: true })).toHaveCount(1);
    await page.waitForTimeout(100);

    expect(await terminalAttachOverlayWasSeen(page)).toBe(false);
  });

  for (const { count, retainedMarker, minLines, minFirstLine } of [
    { count: 3000, retainedMarker: "history-0001界🙂", minLines: 3000, minFirstLine: 1 },
    {
      count: 12050,
      retainedMarker: "history-3000界🙂",
      minLines: GHOSTTY_RETAINED_FLOOR,
      minFirstLine: 2,
    },
  ]) {
    test(`reattach restores retained styled Unicode history from ${count} lines`, async ({
      page,
    }) => {
      await page.addInitScript((limit) => {
        const key = "@paseo:app-settings";
        const settings = JSON.parse(localStorage.getItem(key) ?? "{}");
        localStorage.setItem(key, JSON.stringify({ ...settings, terminalScrollbackLines: limit }));
      }, SCROLLBACK_LIMIT);
      const terminal = await harness.createTerminal({
        name: `history-${count}`,
        command: "/bin/sh",
        args: [
          "-lc",
          `i=1; while [ $i -le ${count} ]; do printf '\\033[31mhistory-%04d界🙂 payload-abcdefghijklmnopqrstuvwxyz0123456789\\033[0m\\n' $i; i=$((i+1)); done; sleep 120`,
        ],
      });
      const last = `history-${String(count).padStart(4, "0")}界🙂`;
      await harness.openTerminal(page, { terminalId: terminal.id });
      await waitForTerminalContent(page, (text) => text.includes(last), 10000);
      expect(await getTerminalBufferText(page)).toContain(retainedMarker);

      await page.reload();
      await waitForTerminalContent(page, (text) => text.includes(last), 10000);

      const restored = await readRestoredHistory(page, [retainedMarker, last]);
      const numbers = Array.from(restored.text.matchAll(HISTORY_PAYLOAD_PATTERN), (m) =>
        Number(m[1]),
      );
      const gaps = numbers.filter((value, index) => index > 0 && value !== numbers[index - 1]! + 1);

      expect(restored.text).toContain(retainedMarker);
      expect(restored.text.includes("history-0001界🙂")).toBe(count <= SCROLLBACK_LIMIT);
      expect(restored.markerStyles).toEqual([
        { marker: retainedMarker, isRedPalette: true },
        { marker: last, isRedPalette: true },
      ]);
      expect(gaps).toEqual([]);
      expect(numbers.at(-1)).toBe(count);
      expect(numbers[0]).toBeGreaterThanOrEqual(minFirstLine);
      expect(numbers[0]).toBeLessThanOrEqual(count - minLines + 1);
      expect(numbers.length).toBeGreaterThanOrEqual(minLines);
      expect(numbers.length).toBeLessThanOrEqual(Math.min(count, SCROLLBACK_LIMIT + restored.rows));
    });
  }
  for (const input of [
    { name: "client blinking bar", presentation: "", shape: "bar" as const, blinking: true },
    {
      name: "program blinking underline",
      presentation: "\x1b[3 q",
      shape: "underline" as const,
      blinking: true,
    },
  ]) {
    test(`reattach preserves the ${input.name} cursor`, async ({ page }) => {
      const terminal = await harness.createTerminal({
        name: "cursor-presentation",
        command: process.execPath,
        args: [
          "-e",
          `process.stdout.write(${JSON.stringify(input.presentation + "CURSOR-READY\r\n")});setInterval(()=>{},1000)`,
        ],
      });
      await harness.openTerminal(page, { terminalId: terminal.id });
      await waitForTerminalContent(page, (text) => text.includes("CURSOR-READY"), 10000);
      await expectTerminalCursor(page, input);
      await page.reload();
      await waitForTerminalContent(page, (text) => text.includes("CURSOR-READY"), 10000);
      await expectTerminalCursor(page, input);
    });
  }

  test("workspace shortcuts return typing to chat after visiting a terminal", async ({ page }) => {
    const other = await harness.createOtherWorkspace();
    const terminal = await other.createTerminal({ name: "chat-return" });
    const agent = await createIdleAgent(harness.client, {
      cwd: harness.tempRepo.path,
      workspaceId: harness.workspaceId,
      title: "Shortcut chat",
    });
    await other.openTerminal(page, { terminalId: terminal.id });
    await page.goto(buildHostAgentDetailRoute(getServerId(), agent.id, agent.workspaceId));
    const composer = page.getByRole("textbox", { name: "Message agent..." });
    await expect(composer).toBeVisible();
    let draft = "";
    for (const word of ["first", "second", "third"]) {
      await other.switchToWorkspaceByShortcut(page);
      await other.expectTerminalFocused(page);
      await harness.switchToWorkspaceByShortcut(page);
      await page.keyboard.type(word);
      draft += word;
      await expectComposerText(composer, draft);
    }
  });

  test("workspace number shortcuts refocus a retained terminal", async ({ page }) => {
    const first = await harness.createTerminal({ name: "focus-first" });
    const other = await harness.createOtherWorkspace();
    const second = await other.createTerminal({ name: "focus-second" });
    await harness.openTerminal(page, { terminalId: first.id });
    await other.openTerminal(page, { terminalId: second.id });
    await other.expectTerminalFocused(page);
    await harness.switchToWorkspaceByShortcut(page);
    await harness.expectTerminalFocused(page);
    await other.switchToWorkspaceByShortcut(page);
    await other.expectTerminalFocused(page);
    await other.typeCommandAndExpectOutput(page, {
      terminalId: second.id,
      command: "printf 'WORKSPACE_FOCUS_OK\\n'",
      output: "WORKSPACE_FOCUS_OK",
    });
  });

  test("workspace selection allows terminal focus after a shortcut", async ({ page }) => {
    const first = await harness.createTerminal({ name: "selection-first" });
    const other = await harness.createOtherWorkspace();
    const second = await other.createTerminal({ name: "selection-second" });
    await harness.openTerminal(page, { terminalId: first.id });
    await other.openTerminal(page, { terminalId: second.id });
    await page
      .getByTestId(`sidebar-workspace-row-${getServerId()}:${harness.workspaceId}`)
      .click({ modifiers: ["Shift"] });
    await expect(page.getByTestId("workspace-selection-count")).toHaveText("1 selected");
    await harness.switchToWorkspaceByShortcut(page);
    await harness.expectTerminalFocused(page);
    await harness.typeCommandAndExpectOutput(page, {
      terminalId: first.id,
      command: "echo SELECTION_FOCUS_OK",
      output: "SELECTION_FOCUS_OK",
    });
    await expect(page.getByTestId("workspace-selection-count")).toHaveText("1 selected");
  });

  test("closing an overlay after returning to a workspace refocuses its terminal", async ({
    page,
  }) => {
    const { first, overlay } = await harness.returnToTerminalUnderCommandCenter(page);
    await expect(overlay.getByTestId("command-center-input")).toBeFocused();
    await closeCommandCenter(page);
    await harness.expectTerminalFocused(page);
    await harness.typeCommandAndExpectOutput(page, {
      terminalId: first.id,
      command: "printf 'OVERLAY_FOCUS_OK\\n'",
      output: "OVERLAY_FOCUS_OK",
    });
  });

  test("moving focus inside an overlay preserves deferred terminal focus", async ({ page }) => {
    const { first, overlay } = await harness.returnToTerminalUnderCommandCenter(page);
    await focusCommandCenterTab(overlay, "Workspaces");
    await closeCommandCenter(page);
    await harness.expectTerminalFocused(page);
    await harness.typeCommandAndExpectOutput(page, {
      terminalId: first.id,
      command: "printf 'OVERLAY_MOVE_FOCUS_OK\\n'",
      output: "OVERLAY_MOVE_FOCUS_OK",
    });
  });

  test("deferred terminal focus does not steal focus from a button", async ({ page }) => {
    const { overlay } = await harness.returnToTerminalUnderCommandCenter(page);
    await expect(overlay.getByTestId("command-center-input")).toBeFocused();
    await harness.closeOverlayAndFocusButtonBeforeRetry(page);
    await expect(page.getByTestId("sidebar-settings")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/settings/);
  });
});
