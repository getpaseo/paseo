import type { Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import {
  getOrInstallDaemonWebSocketGate,
  type DaemonWebSocketGate,
} from "../support/helpers/daemon-websocket-gate";
import {
  expectTerminalBufferLine,
  TerminalE2EHarness,
  terminalInput,
  terminalTab,
  visibleTerminal,
} from "../support/helpers/terminal-dsl";
import {
  disconnectTerminalHost,
  expectKeptTerminalView,
  expectTerminalReconnected,
  expectTerminalReconnecting,
  rememberTerminalView,
  watchTerminalNotices,
} from "../support/helpers/terminal-disconnect";
import { getTerminalBufferSnapshot, getTerminalBufferText } from "../support/helpers/terminal-perf";
import type { SeedDaemonClient } from "../support/helpers/seed-client";

/** Prints history to scroll through, then answers every line it reads. */
const ECHO_PROGRAM = {
  command: "/bin/sh",
  args: [
    "-c",
    "i=1; while [ $i -le 200 ]; do echo history-$i; i=$((i+1)); done; echo READY; " +
      'while read -r line; do echo "heard $line"; done',
  ],
};

async function sendLine(page: Page, line: string): Promise<void> {
  await terminalInput(page).focus();
  await page.keyboard.type(line);
  await page.keyboard.press("Enter");
}

async function scrollTerminalToLine(page: Page, line: number): Promise<void> {
  await page.evaluate((target) => window.__paseoTerminal!.scrollToLine(target), line);
}

async function wheelTerminalUp(page: Page): Promise<void> {
  const { viewportY } = await getTerminalBufferSnapshot(page);
  await page.mouse.wheel(0, -200);
  await expect
    .poll(async () => (await getTerminalBufferSnapshot(page)).viewportY)
    .toBeLessThan(viewportY);
}

async function reconnectSeedClients(clients: readonly SeedDaemonClient[]): Promise<void> {
  await expect
    .poll(
      async () => {
        const results = await Promise.allSettled(clients.map((client) => client.connect()));
        return results.every((result) => result.status === "fulfilled");
      },
      { timeout: 60_000, intervals: [200, 500, 1_000] },
    )
    .toBe(true);
}

/** Reads the terminal on its host, past the app that lost it. */
async function expectHostTerminalLine(
  harness: TerminalE2EHarness,
  terminalId: string,
  line: string,
): Promise<void> {
  await expect
    .poll(async () => (await harness.client.captureTerminal(terminalId)).lines)
    .toContain(line);
}

async function findInTerminal(page: Page, text: string): Promise<void> {
  await terminalInput(page).press("ControlOrMeta+f");
  await page.getByRole("textbox", { name: "Find in pane", exact: true }).fill(text);
  await expect(page.getByRole("status", { name: "Find matches" })).toHaveText("1 of 1");
  await page.keyboard.press("Escape");
}

async function selectAndCopyLine(page: Page, line: string): Promise<void> {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.evaluate((text) => {
    const terminal = window.__paseoTerminal!;
    const buffer = terminal.buffer.active;
    for (let row = 0; row < buffer.length; row += 1) {
      if (buffer.getLine(row)?.translateToString(true) !== text) continue;
      terminal.scrollToLine(row);
      terminal.select(0, row, text.length);
    }
  }, line);
  await terminalInput(page).press("Control+c");
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(line);
}

test.describe("a terminal whose host disconnects", () => {
  let harness: TerminalE2EHarness;
  let gate: DaemonWebSocketGate;

  test.beforeEach(async ({ page }) => {
    gate = await getOrInstallDaemonWebSocketGate(page);
    harness = await TerminalE2EHarness.create({ tempPrefix: "terminal-disconnect-" });
  });

  test.afterEach(async () => {
    await harness.cleanup();
  });

  test("stays readable, drops typing, and catches up on reconnect", async ({ page }) => {
    const terminal = await harness.createTerminal({ name: "kept", ...ECHO_PROGRAM });
    await harness.openTerminal(page, { terminalId: terminal.id });
    await expectTerminalBufferLine(page, "READY");
    await rememberTerminalView(page);
    const notices = await watchTerminalNotices(page);

    await test.step("The screen and scrollback stay after the connection drops", async () => {
      await scrollTerminalToLine(page, 40);
      const before = await getTerminalBufferSnapshot(page);
      await disconnectTerminalHost(gate);
      await expectTerminalReconnecting(page);
      expect(await getTerminalBufferSnapshot(page)).toEqual(before);
      await expectKeptTerminalView(page);
      await expect(terminalTab(page, terminal.id)).toBeVisible();
    });

    await test.step("Scroll, select, copy and find keep working", async () => {
      await visibleTerminal(page).hover();
      await wheelTerminalUp(page);
      await selectAndCopyLine(page, "history-120");
      await findInTerminal(page, "history-57");
    });

    await test.step("Typing goes nowhere while the terminal keeps running", async () => {
      await sendLine(page, "typed-offline");
      harness.client.sendTerminalInput(terminal.id, { type: "input", data: "from-the-host\r" });
      await expectHostTerminalLine(harness, terminal.id, "heard from-the-host");
      expect(await getTerminalBufferText(page)).not.toContain("from-the-host");
    });

    await test.step("Typing stays blocked after subscribe until the replay commits", async () => {
      gate.holdTerminalReplay();
      gate.restore();
      await gate.waitForHeldTerminalReplay();
      await expectTerminalReconnecting(page);
      await sendLine(page, "during-slow-replay");
      expect(await getTerminalBufferText(page)).not.toContain("from-the-host");
      gate.releaseHeldTerminalReplay();
      await expectTerminalReconnected(page);
      await expectTerminalBufferLine(page, "heard from-the-host");
      expect(await getTerminalBufferText(page)).toContain("history-1\n");
      await expectKeptTerminalView(page);
      await sendLine(page, "typed-online");
      await expectTerminalBufferLine(page, "heard typed-online");
      const text = await getTerminalBufferText(page);
      expect(text).not.toContain("typed-offline");
      expect(text).not.toContain("during-slow-replay");
    });

    expect(await notices.seen()).toEqual([]);
  });

  test("closes its tab without an error when it was killed during the outage", async ({ page }) => {
    const kept = await harness.createTerminal({ name: "kept", ...ECHO_PROGRAM });
    const killed = await harness.createTerminal({ name: "killed", ...ECHO_PROGRAM });
    await harness.openTerminal(page, { terminalId: kept.id });
    await harness.openTerminal(page, { terminalId: killed.id });
    await expectTerminalBufferLine(page, "READY");
    const notices = await watchTerminalNotices(page);

    await disconnectTerminalHost(gate);
    await expectTerminalReconnecting(page);
    await harness.killTerminal(killed.id);
    await expect.poll(() => harness.listTerminalIds()).toEqual([kept.id]);
    await expect(terminalTab(page, killed.id)).toBeVisible();

    gate.restore();
    await expect(terminalTab(page, killed.id)).toHaveCount(0);
    await expect(terminalTab(page, kept.id)).toBeVisible();
    await expect(page.getByTestId("terminal-reconnecting-toast")).toBeHidden();
    expect(await notices.seen()).toEqual([]);
  });

  test("an attach cut off by the disconnect shows no error", async ({ page }) => {
    const terminal = await harness.createTerminal({ name: "cut-off", ...ECHO_PROGRAM });
    await harness.openTerminal(page, { terminalId: terminal.id });
    await expectTerminalBufferLine(page, "READY");
    const notices = await watchTerminalNotices(page);

    await disconnectTerminalHost(gate);
    gate.holdNextClientRequest("subscribe_terminal_request");
    gate.restore();
    await gate.waitForHeldClientRequest();
    await expectTerminalReconnecting(page);
    await disconnectTerminalHost(gate);
    await expectTerminalReconnecting(page);
    gate.restore();

    await expectTerminalReconnected(page);
    await sendLine(page, "typed-online");
    await expectTerminalBufferLine(page, "heard typed-online");
    expect(await notices.seen()).toEqual([]);
  });

  test("resumes in the same view after the daemon restarts", async ({ page, e2eWorkerClient }) => {
    test.setTimeout(120_000);
    const terminal = await harness.createTerminal({ name: "restarted", ...ECHO_PROGRAM });
    await harness.openTerminal(page, { terminalId: terminal.id });
    await expectTerminalBufferLine(page, "READY");
    await rememberTerminalView(page);
    const notices = await watchTerminalNotices(page);

    gate.holdNextClientRequest("subscribe_terminal_request");
    try {
      await harness.restartDaemon();
      await gate.waitForHeldClientRequest();
      await expectTerminalReconnecting(page);
      gate.releaseHeldClientRequest();
      await expectTerminalReconnected(page, { timeout: 60_000 });
      await expectKeptTerminalView(page);
      await sendLine(page, "after-restart");
      await expectTerminalBufferLine(page, "heard after-restart");
      expect(await notices.seen()).toEqual([]);
    } finally {
      // The restart also dropped the clients that clean up after this test.
      await reconnectSeedClients([harness.client, e2eWorkerClient]);
    }
  });

  test("keeps the phone key bar in place with its keys disabled", async ({ page }) => {
    const terminal = await harness.createTerminal({ name: "key-bar", ...ECHO_PROGRAM });
    await harness.openTerminal(page, { terminalId: terminal.id });
    await expectTerminalBufferLine(page, "READY");
    await page.setViewportSize({ width: 390, height: 844 });
    const keyBar = page.getByTestId("terminal-virtual-keyboard").filter({ visible: true });
    const escape = keyBar.getByRole("button", { name: "Esc", exact: true });
    const ctrl = keyBar.getByRole("button", { name: "Ctrl", exact: true });
    await expect(escape).toBeEnabled();

    await disconnectTerminalHost(gate);
    await expectTerminalReconnecting(page);
    await expect(escape).toBeDisabled();
    await expect(ctrl).toBeDisabled();

    gate.restore();
    await expectTerminalReconnected(page);
    await expect(escape).toBeEnabled();
    await expect(ctrl).toBeEnabled();
  });
});
