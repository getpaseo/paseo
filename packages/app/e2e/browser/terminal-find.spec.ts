import { getServerId } from "../support/helpers/server-id";
import { runWorkspaceActionFromCommandCenter } from "../support/helpers/command-center-workspace-actions";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test, type Page } from "../support/fixtures";
import { TerminalE2EHarness } from "../support/helpers/terminal-dsl";
import { getTerminalBufferText, buildTerminalWorkspaceUrl } from "../support/helpers/terminal-perf";

function query(page: Page) {
  return page.getByRole("textbox", { name: "Find in pane", exact: true }).filter({ visible: true });
}
function status(page: Page) {
  return page.getByRole("status", { name: "Find matches" }).filter({ visible: true });
}
function input(page: Page) {
  return page
    .getByTestId("terminal-surface")
    .filter({ visible: true })
    .locator(".xterm-helper-textarea");
}
async function openFind(page: Page, text?: string) {
  await input(page).press("ControlOrMeta+f");
  await expect(query(page)).toBeFocused();
  if (text !== undefined) await query(page).fill(text);
}
async function expectSelectedQuery(page: Page, text: string) {
  await expect(query(page)).toBeFocused();
  await expect(query(page)).toHaveValue(text);
  await expect
    .poll(() =>
      query(page).evaluate((el: HTMLInputElement) => [el.selectionStart, el.selectionEnd]),
    )
    .toEqual([0, text.length]);
}
/** The current match is selected and scrolled into the visible rows. */
async function expectMatchInView(page: Page) {
  await expect
    .poll(() =>
      page.evaluate(() => {
        const term = window.__paseoTerminal!;
        const selection = term.getSelectionPosition();
        if (!selection) return false;
        const firstRow = term.buffer.active.viewportY;
        return selection.start.y >= firstRow && selection.start.y < firstRow + term.rows;
      }),
    )
    .toBe(true);
}
async function viewport(page: Page) {
  return page.evaluate(
    () =>
      (window as Window & { __paseoTerminal?: { buffer: { active: { viewportY: number } } } })
        .__paseoTerminal?.buffer.active.viewportY,
  );
}

// Switches tabs inside the loaded app: a page load per program outgrows the test timeout.
async function switchToTerminal(page: Page, terminalId: string) {
  await page.getByTestId(`workspace-tab-terminal_${terminalId}`).first().click();
  await page.getByTestId("terminal-surface").filter({ visible: true }).click();
}

async function openControlCharacterTerminal(page: Page) {
  await test.step("Run cat -v in a real bash terminal", async () => {
    const terminal = await harness.createTerminal({
      name: "Control characters",
      command: "bash",
      // Disable the tty's echo so ^F proves cat received the byte. Noncanonical
      // input lets cat print it immediately, without waiting for Enter.
      args: ["--noprofile", "--norc", "-c", "stty -echo -icanon; printf 'CAT_READY\\n'; cat -v"],
    });
    await switchToTerminal(page, terminal.id);
    await expect.poll(() => getTerminalBufferText(page)).toContain("CAT_READY");
  });
}

async function pressTerminalShortcut(page: Page, shortcut: string) {
  await test.step(`Press ${shortcut} in the terminal`, async () => {
    await input(page).press(shortcut);
  });
}

async function expectFindClosed(page: Page) {
  await expect(query(page)).toBeHidden();
  await expect(input(page)).toBeFocused();
}

async function expectCatControlF(page: Page) {
  await test.step("Cat displays ^F while Find stays closed", async () => {
    await expect.poll(() => getTerminalBufferText(page)).toContain("^F");
    await expectFindClosed(page);
  });
}

async function expectVimPageDown(page: Page, before: { lastLine: number }) {
  await test.step("Vim pages down while Find stays closed", async () => {
    // Vim's Ctrl+F keeps two lines of overlap, so the new page starts one before the old last line.
    await expect.poll(() => visibleTopLineNumber(page)).toBe(before.lastLine - 1);
    await expectFindClosed(page);
  });
}

async function expectCatRoundTrip(page: Page) {
  await test.step("Wait for cat to echo subsequent input from the pty", async () => {
    await input(page).pressSequentially("PTY_ROUND_TRIP");
    await input(page).press("Enter");
    await expect.poll(() => getTerminalBufferText(page)).toContain("PTY_ROUND_TRIP");
  });
}

async function openNumberedFileInVim(page: Page) {
  return test.step("Open 300 numbered lines in vim without user configuration", async () => {
    const terminal = await harness.createTerminal({
      name: "Vim page down",
      command: "bash",
      args: [
        "--noprofile",
        "--norc",
        "-c",
        "seq 1 300 > numbered-lines.txt && vim -u NONE -i NONE numbered-lines.txt; printf 'VIM_EXITED\\n'; cat",
      ],
    });
    await switchToTerminal(page, terminal.id);
    await expectVimFirstPage(page);
    const screen = await readVimScreen(page);
    return { lastLine: screen.numberedLines.at(-1)! };
  });
}

async function readVimScreen(page: Page) {
  const rows = await page.evaluate(
    () => (window as Window & { __paseoTerminal: { rows: number } }).__paseoTerminal.rows,
  );
  const text = await getTerminalBufferText(page);
  const numberedLines = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^\d+$/.test(line))
    .map(Number);
  return { rows, text, numberedLines };
}

async function expectVimFirstPage(page: Page) {
  await expect(async () => {
    const screen = await readVimScreen(page);
    // The captured screen has one numbered file line per row, except Vim's
    // bottom command row. Derive the last visible line from the fitted terminal.
    expect(screen.numberedLines).toEqual(Array.from({ length: screen.rows - 1 }, (_, i) => i + 1));
    expect(screen.text).not.toContain("300L");
  }).toPass({ timeout: 10_000 });
}

async function visibleTopLineNumber(page: Page) {
  // Vim uses the alternate screen, so its active buffer starts at the visible top row.
  return Number((await getTerminalBufferText(page)).split("\n")[0].trim());
}

async function quitVim(page: Page) {
  await test.step("Leave vim with Escape and :q!", async () => {
    await input(page).press("Escape");
    await input(page).pressSequentially(":q!");
    await input(page).press("Enter");
    await expect.poll(() => getTerminalBufferText(page)).toContain("VIM_EXITED");
  });
}

interface TerminalChord {
  key: string;
  bytes: string;
}

async function openKeyboardCapture(page: Page) {
  await test.step("Open a real terminal process that reports received bytes", async () => {
    const terminal = await harness.createTerminal({
      name: "Keyboard bytes",
      command: process.execPath,
      args: [
        "-e",
        `
        process.stdin.setRawMode(true);
        let received = Buffer.alloc(0);
        process.stdin.on('data', chunk => {
          received = Buffer.concat([received, chunk]);
          process.stdout.write('\\r\\nBYTES:' + received.toString('hex') + ':END\\r\\n');
        });
        console.log('KEYBOARD_READY');
      `,
      ],
    });
    await harness.openTerminal(page, { terminalId: terminal.id });
    await expect.poll(() => getTerminalBufferText(page)).toContain("KEYBOARD_READY");
  });
}

async function expectTerminalChords(page: Page, chords: TerminalChord[]) {
  let received = "";
  for (const chord of chords) {
    await test.step(`${chord.key} sends ${JSON.stringify(chord.bytes)}`, async () => {
      await pressTerminalShortcut(page, chord.key);
      // A printable sentinel proves delivery even for chords expected to send nothing.
      await input(page).pressSequentially("x");
      received += Buffer.from(chord.bytes + "x").toString("hex");
      await expect.poll(() => getTerminalBufferText(page)).toContain(`BYTES:${received}:END`);
    });
  }
}

let harness: TerminalE2EHarness;
test.beforeEach(async () => {
  harness = await TerminalE2EHarness.create({ tempPrefix: "terminal-find-" });
});
test.afterEach(async () => {
  await harness.cleanup();
});

test.describe("macOS terminal shortcuts", () => {
  test.use({
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  });

  test("Control chords reach the terminal and Command+F opens Find", async ({ page }) => {
    await test.step("editing chords keep Control and Command apart", async () => {
      await openKeyboardCapture(page);
      await expectTerminalChords(page, [
        { key: "Meta+ArrowLeft", bytes: "\x01" },
        { key: "Meta+ArrowRight", bytes: "\x05" },
        { key: "Alt+ArrowLeft", bytes: "\x1bb" },
        { key: "Alt+ArrowRight", bytes: "\x1bf" },
        { key: "Meta+Backspace", bytes: "\x15" },
        { key: "Control+c", bytes: "\x03" },
        { key: "Control+a", bytes: "\x01" },
        { key: "Control+e", bytes: "\x05" },
        { key: "Control+v", bytes: "\x16" },
        { key: "Control+f", bytes: "\x06" },
        { key: "ArrowLeft", bytes: "\x1b[D" },
        { key: "ArrowRight", bytes: "\x1b[C" },
        { key: "Alt+Backspace", bytes: "\x1b\x7f" },
        { key: "Control+Alt+ArrowLeft", bytes: "\x1b[1;7D" },
      ]);
      await pressTerminalShortcut(page, "Meta+f");
      await expect(query(page)).toBeFocused();
    });

    await openControlCharacterTerminal(page);
    await pressTerminalShortcut(page, "Control+f");
    await expectCatControlF(page);
    await pressTerminalShortcut(page, "Meta+f");
    await expect(query(page)).toBeFocused();

    const before = await openNumberedFileInVim(page);
    await pressTerminalShortcut(page, "Control+f");
    await expectVimPageDown(page, before);
    await quitVim(page);
  });
});

async function useLinuxKeyboardPlatform(page: Page) {
  // A user agent alone leaves navigator.platform as MacIntel on macOS hosts.
  // Emulate both browser identity fields before the app reads its keyboard policy.
  const session = await page.context().newCDPSession(page);
  await session.send("Emulation.setUserAgentOverride", {
    userAgent:
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
    platform: "Linux x86_64",
  });
}

test("Linux chords reach the terminal and Control+F opens Find without sending ^F", async ({
  page,
}) => {
  await useLinuxKeyboardPlatform(page);
  await test.step("editing chords keep Control, Alt and Meta distinct", async () => {
    await openKeyboardCapture(page);
    await expectTerminalChords(page, [
      { key: "Meta+ArrowLeft", bytes: "" },
      { key: "Meta+ArrowRight", bytes: "" },
      { key: "Alt+ArrowLeft", bytes: "\x1b[1;3D" },
      { key: "Alt+ArrowRight", bytes: "\x1b[1;3C" },
      { key: "Meta+Backspace", bytes: "\x7f" },
      { key: "Control+c", bytes: "\x03" },
      { key: "Control+a", bytes: "\x01" },
      { key: "Control+e", bytes: "\x05" },
      { key: "Control+ArrowLeft", bytes: "\x1b[1;5D" },
      { key: "Control+ArrowRight", bytes: "\x1b[1;5C" },
      { key: "Control+Backspace", bytes: "\x08" },
      { key: "Alt+Backspace", bytes: "\x1b\x7f" },
    ]);
    await pressTerminalShortcut(page, "Control+f");
    await expect(query(page)).toBeFocused();
  });

  await openControlCharacterTerminal(page);
  await pressTerminalShortcut(page, "Control+f");
  await expect(query(page)).toBeFocused();
  await test.step("Close Find and return focus to the terminal", async () => {
    await query(page).press("Escape");
    await expectFindClosed(page);
  });
  await expectCatRoundTrip(page);
  await test.step("Cat received subsequent input without any ^F", async () => {
    expect(await getTerminalBufferText(page)).not.toContain("^F");
  });
});

test("searches retained output without sending Find input to the shell", async ({ page }) => {
  const received = path.join(harness.tempRepo.path, "received.txt");
  const trigger = path.join(harness.tempRepo.path, "output.trigger");
  const bottomTrigger = path.join(harness.tempRepo.path, "bottom.trigger");
  const script = `stty -echo; printf 'first a.b\\n'; for i in $(seq 1 90); do printf 'line %s\\n' "$i"; done; printf 'last A.B\\nREADY\\n'; (while [ ! -f output.trigger ]; do sleep 0.05; done; printf 'new output\\n'; while [ ! -f bottom.trigger ]; do sleep 0.05; done; for i in $(seq 1 30); do printf 'bottom output %s\\n' "$i"; done) & while IFS= read -r line; do printf '%s\\n' "$line" >> received.txt; done`;
  await writeFile(received, "");
  const terminal = await harness.createTerminal({
    name: "Find fixture",
    command: "bash",
    args: ["--noprofile", "--norc", "-c", script],
  });
  await harness.openTerminal(page, { terminalId: terminal.id });
  await expect.poll(() => getTerminalBufferText(page)).toContain("READY");
  await openFind(page, "a.b");
  await expect(status(page)).toHaveText("2 of 2");
  await query(page).press("Shift+Enter");
  await expect(status(page)).toHaveText("1 of 2");
  await expectMatchInView(page);
  const inspected = await viewport(page);
  await writeFile(trigger, "go");
  await expect.poll(() => getTerminalBufferText(page)).toContain("new output");
  await expect.poll(() => viewport(page)).toBe(inspected);
  await query(page).press("Enter");
  await expect(status(page)).toHaveText("2 of 2");
  const inspectedBottom = await viewport(page);
  await writeFile(bottomTrigger, "go");
  await expect.poll(() => getTerminalBufferText(page)).toContain("bottom output 30");
  await expect.poll(() => viewport(page)).toBe(inspectedBottom);
  await expectMatchInView(page);
  await query(page).press("Enter");
  await expect(status(page)).toHaveText("1 of 2");
  await query(page).press("ControlOrMeta+f");
  await expectSelectedQuery(page, "a.b");
  await query(page).fill("A.B");
  await expect(status(page)).toHaveText("1 of 2");
  await query(page).fill("absent[.*]");
  await expect(status(page)).toHaveText("No matches");
  await query(page).fill("a.b");
  await expect(page.locator(".xterm-find-result-decoration").first()).toBeAttached();
  await query(page).press("Escape");
  await expect(query(page)).toBeHidden();
  await expect(input(page)).toBeFocused();
  await expect(page.locator(".xterm-find-result-decoration")).toHaveCount(0);
  await input(page).pressSequentially("only-shell-input");
  await input(page).press("Enter");
  await expect.poll(() => readFile(received, "utf8")).toBe("only-shell-input\n");
  await input(page).pressSequentially("discard");
  await input(page).press("Control+u");
  await input(page).pressSequentially("ordinary-input");
  await input(page).press("Enter");
  await expect.poll(() => readFile(received, "utf8")).toBe("only-shell-input\nordinary-input\n");
  await openFind(page);
  await expectSelectedQuery(page, "a.b");
  await expect(status(page)).toHaveText(/of 2/);
  await expectMatchInView(page);
  await expect(page.getByRole("button", { name: "Toggle replace" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Find", exact: true })).toHaveCount(0);
});

test("keeps terminal Find owned by retained tabs and the focused split pane", async ({ page }) => {
  // This journey selects tabs from the full rails in both split panes.
  await page.setViewportSize({ width: 1600, height: 900 });
  const first = await harness.createTerminal({
    name: "First search",
    command: "bash",
    args: ["-c", "printf 'first needle\\n'; cat"],
  });
  const second = await harness.createTerminal({
    name: "Second search",
    command: "bash",
    args: ["-c", "printf 'second needle\\nsecond needle\\n'; cat"],
  });
  await harness.openTerminal(page, { terminalId: first.id });
  await openFind(page, "needle");
  await expect(status(page)).toHaveText("1 of 1");
  await page.getByTestId(`workspace-tab-terminal_${second.id}`).first().click();
  await openFind(page, "needle");
  await expect(status(page).filter({ visible: true })).toHaveText("2 of 2");
  await query(page).filter({ visible: true }).press("Escape");
  await page.getByTestId(`workspace-tab-terminal_${first.id}`).first().click();
  await input(page).press("ControlOrMeta+f");
  await expectSelectedQuery(page, "needle");
  await expect(status(page).filter({ visible: true })).toHaveText("1 of 1");
  await query(page).filter({ visible: true }).press("Escape");
  await runWorkspaceActionFromCommandCenter(page, "Split pane right");
  await page.getByTestId(`workspace-tab-terminal_${second.id}`).first().click();
  await runWorkspaceActionFromCommandCenter(page, "Move tab right");
  const left = page
    .getByTestId("split-group-child")
    .filter({ has: page.getByTestId(`workspace-tab-terminal_${first.id}`) });
  const right = page
    .getByTestId("split-group-child")
    .filter({ has: page.getByTestId(`workspace-tab-terminal_${second.id}`) });
  await expect(left.locator(".xterm-helper-textarea")).toHaveCount(1);
  await expect(right.locator(".xterm-helper-textarea")).toHaveCount(1);
  await right.getByTestId("terminal-surface").click();
  await right.locator(".xterm-helper-textarea").press("ControlOrMeta+f");
  await expect(right.getByRole("textbox", { name: "Find in pane", exact: true })).toBeFocused();
  await right.getByRole("textbox", { name: "Find in pane", exact: true }).fill("needle");
  await expect(right.getByRole("status", { name: "Find matches" })).toHaveText(/of 2/);
  await expect(left.getByRole("textbox", { name: "Find in pane", exact: true })).toHaveCount(0);
  await right.getByRole("textbox", { name: "Find in pane", exact: true }).press("Escape");
  await left.getByTestId("terminal-surface").click();
  await left.locator(".xterm-helper-textarea").press("ControlOrMeta+f");
  await expect(left.getByRole("textbox", { name: "Find in pane", exact: true })).toBeFocused();
  await left.getByRole("textbox", { name: "Find in pane", exact: true }).fill("needle");
  await expect(left.getByRole("status", { name: "Find matches" })).toHaveText("1 of 1");
});

test("keeps the shared Find controls usable in a compact browser", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 720 });
  const terminal = await harness.createTerminal({
    name: "Compact search",
    command: "bash",
    args: ["-c", "printf 'needle\\nneedle\\n'; cat"],
  });
  await page.goto(buildTerminalWorkspaceUrl(harness.workspaceId, terminal.id));
  await expect(page.getByTestId("terminal-surface")).toBeVisible();
  await page.getByTestId("terminal-surface").click();
  await openFind(page, "needle");
  await expect(status(page)).toHaveText("2 of 2");
  await page.getByRole("button", { name: "Previous match" }).click();
  await expect(status(page)).toHaveText("1 of 2");
  await page.getByRole("button", { name: "Next match" }).click();
  await expect(status(page)).toHaveText("2 of 2");
  await expect(page.getByLabel("Find", { exact: true })).toBeInViewport({ ratio: 1 });
  await page.getByRole("button", { name: "Close Find" }).click();
  await expect(input(page)).toBeFocused();
});

// A phone browser installs xterm's document-level touch gesture listener too.
// Keep this journey touch-enabled so it catches duplicate scroll handling.
test.describe("terminal history with a finger", () => {
  test.use({ isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 } });

  test("scrolls history, then drives a full-screen and a mouse-aware program", async ({ page }) => {
    await openPhoneTouchProgram(page);

    await test.step("scrolling history does not focus the input", async () => {
      await blurTerminalInput(page);
      await expectSingleFingerScroll(page, 24);
      await expect(input(page)).not.toBeFocused();
      await expectSingleFingerScroll(page, 1);
      await expect(input(page)).not.toBeFocused();
    });

    await test.step("Tap the terminal to focus its input", async () => {
      await tapTerminalScreen(page);
      await expect(input(page)).toBeFocused();
    });

    await test.step("Scroll history with the mouse wheel", async () => {
      await expectMouseWheelScrollsHistory(page);
    });

    await test.step("finger scrolling keeps a floating keyboard's input focused", async () => {
      // A floating keyboard leaves the visual viewport unchanged.
      await expectSingleFingerScroll(page, 24);
      await expect(input(page)).toBeFocused();
      await expect(input(page)).toHaveAttribute("virtualkeyboardpolicy", "manual");
      // Android Back also leaves the input focused. A tap restores automatic keyboard opening.
      await tapTerminalScreen(page);
      await expect(input(page)).not.toHaveAttribute("virtualkeyboardpolicy");
    });

    await test.step("a drag sends arrow keys to a full-screen program", async () => {
      await switchTouchProgram(page, { key: "a", ready: "ALTERNATE_READY" });
      await expectTerminalModes(page, { buffer: "alternate", mouse: "none" });
      await expectFingerDragSends(page, "TOUCH_BYTES:1b4f41");
    });

    await test.step("a drag sends wheel events to a mouse-aware program", async () => {
      await switchTouchProgram(page, { key: "m", ready: "MOUSE_READY" });
      await expectTerminalModes(page, { buffer: "normal", mouse: "vt200" });
      await expectFingerDragSends(page, "TOUCH_BYTES:1b5b3c3634");
    });
  });
});

async function expectFingerDragSends(page: Page, prefix: string) {
  await dragTerminalWithFinger(page, 24, async () => {
    await expect.poll(() => getTerminalBufferText(page)).toContain(prefix);
  });
}

// Prints history, then enters the input mode named by the key it receives and
// reports every other byte, so one terminal covers all three touch behaviours.
const TOUCH_PROGRAM = `
process.stdin.setRawMode(true);
for (let line = 1; line <= 150; line++) process.stdout.write("HISTORY_" + line + "\\r\\n");
process.stdin.on("data", (chunk) => {
  const key = chunk.toString();
  if (key === "a") {
    process.stdout.write("\\x1b[?1049h\\x1b[?1hALTERNATE_READY\\r\\n");
  } else if (key === "m") {
    process.stdout.write("\\x1b[?1049l\\x1b[?1l\\x1b[?1000h\\x1b[?1006hMOUSE_READY\\r\\n");
  } else {
    process.stdout.write("\\r\\nTOUCH_BYTES:" + chunk.toString("hex") + ":END\\r\\n");
  }
});
`;

async function openPhoneTouchProgram(page: Page) {
  await harness.createTerminal({
    name: "Touch program",
    command: process.execPath,
    args: ["-e", TOUCH_PROGRAM],
  });
  await openPhoneTerminal(page);
  await expect.poll(() => getTerminalBufferText(page)).toContain("HISTORY_150");
  await expect
    .poll(() => page.evaluate(() => window.__paseoTerminal!.buffer.active.baseY))
    .toBeGreaterThan(0);
  await page.evaluate(() => window.__paseoTerminal!.scrollToBottom());
  await expect.poll(() => viewport(page)).toBeGreaterThan(0);
}

async function switchTouchProgram(page: Page, program: { key: string; ready: string }) {
  await input(page).press(program.key);
  await expect.poll(() => getTerminalBufferText(page)).toContain(program.ready);
}

async function expectTerminalModes(
  page: Page,
  expected: { buffer: "alternate" | "normal"; mouse: "none" | "vt200" },
) {
  await expect
    .poll(() =>
      page.evaluate(() => ({
        buffer: window.__paseoTerminal!.buffer.active.type,
        mouse: window.__paseoTerminal!.modes.mouseTrackingMode,
      })),
    )
    .toEqual(expected);
}

function terminalScreen(page: Page) {
  return page.getByTestId("terminal-surface").filter({ visible: true }).locator(".xterm-screen");
}

async function tapTerminalScreen(page: Page) {
  const box = await terminalScreen(page).boundingBox();
  expect(box).not.toBeNull();
  await page.touchscreen.tap(box!.x + box!.width / 2, box!.y + box!.height / 3);
}

async function blurTerminalInput(page: Page) {
  await input(page).evaluate((element) => element.blur());
  await expect(input(page)).not.toBeFocused();
}

async function openPhoneTerminal(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "Open menu", exact: true }).click();
  await page.getByTestId(`sidebar-workspace-row-${getServerId()}:${harness.workspaceId}`).click();
  await expect(page.getByRole("textbox", { name: "Terminal input" })).toBeVisible();
  await expect(page.getByTestId("terminal-surface").filter({ visible: true })).toBeVisible();
  // The terminal stays mounted while the sidebar's closing backdrop still intercepts input.
  // A trial click waits until the screen is the thing under the pointer.
  await terminalScreen(page).click({ trial: true });
}

async function expectMouseWheelScrollsHistory(page: Page) {
  const beforeWheel = (await viewport(page))!;
  await page.mouse.move(200, 300);
  await page.mouse.wheel(0, -120);
  await expect.poll(() => viewport(page)).toBeLessThan(beforeWheel);
}

async function expectSingleFingerScroll(page: Page, moves: number) {
  await dragTerminalWithFinger(page, moves, async ({ lineHeight, before }) => {
    await expect.poll(async () => before - (await viewport(page))!).toBeGreaterThan(0);
    const moved = before - (await viewport(page))!;
    expect(moved, "one gesture must not scroll twice its physical distance").toBeLessThanOrEqual(
      Math.ceil(120 / lineHeight),
    );
  });
}

async function dragTerminalWithFinger(
  page: Page,
  moves: number,
  inspect: (state: { lineHeight: number; before: number }) => Promise<void>,
) {
  await test.step(`Drag history with ${moves} touch moves`, async () => {
    const screen = page
      .getByTestId("terminal-surface")
      .filter({ visible: true })
      .locator(".xterm-screen");
    const box = await screen.boundingBox();
    if (!box) throw new Error("Terminal screen is not visible");
    const rows = await page.evaluate(() => window.__paseoTerminal!.rows);
    const lineHeight = box.height / rows;
    const before = (await viewport(page))!;
    const session = await page.context().newCDPSession(page);
    try {
      const start = { x: box.x + box.width / 2, y: box.y + box.height / 3 };
      await session.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [{ ...start, id: 1 }],
      });
      for (let step = 1; step <= moves; step++) {
        await session.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: [{ x: start.x, y: start.y + (120 * step) / moves, id: 1 }],
        });
      }
      // Check before lifting the finger to exclude inertial scrolling.
      await inspect({ lineHeight, before });
    } finally {
      await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await session.detach();
    }
  });
}
