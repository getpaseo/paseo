import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test, type Page } from "../support/fixtures";
import { TerminalE2EHarness } from "../support/helpers/terminal-dsl";
import { waitForTerminalContent } from "../support/helpers/terminal-perf";
import { expectExplorerEntryVisible, expectFileTabOpen } from "../support/helpers/file-explorer";

async function followPrintedTerminalPath(
  page: Page,
  harness: TerminalE2EHarness,
  target: string,
): Promise<void> {
  const terminal = await harness.createTerminal({
    name: path.basename(target),
    command: "bash",
    args: ["--noprofile", "--norc", "-c", 'printf "%s\\n" "$1"; exec cat', "bash", target],
  });
  await harness.openTerminal(page, { terminalId: terminal.id });
  await waitForTerminalContent(page, (text) => text.includes(target), 10_000);

  // The terminal prints the path at the first cell. Xterm links are canvas targets.
  const screen = page
    .getByTestId("terminal-surface")
    .filter({ visible: true })
    .locator(".xterm-screen");
  const rows = await page.evaluate(() => window.__paseoTerminal!.rows);
  const bounds = await screen.boundingBox();
  expect(bounds).not.toBeNull();
  await screen.hover({ position: { x: 4, y: bounds!.height / rows / 2 } });
  await expect(page.locator(".xterm-cursor-pointer").filter({ visible: true })).toBeVisible();
  await screen.click({
    position: { x: 4, y: bounds!.height / rows / 2 },
    modifiers: ["ControlOrMeta"],
  });
}

test("terminal links distinguish an outside folder from an outside file", async ({ page }) => {
  const harness = await TerminalE2EHarness.create({ tempPrefix: "terminal-links-" });
  const folder = await mkdtemp(path.join(tmpdir(), "terminal-folder-"));
  const file = path.join(folder, "note.txt");
  await writeFile(file, "Outside file contents");
  try {
    await followPrintedTerminalPath(page, harness, folder);
    await expect(
      page.getByText(`${folder} is outside this workspace`, { exact: true }),
    ).toBeVisible();

    await followPrintedTerminalPath(page, harness, file);
    await expectFileTabOpen(page, file);
    await expect(page.getByText("Outside file contents", { exact: true })).toBeVisible();
  } finally {
    await harness.cleanup();
    await rm(folder, { recursive: true, force: true });
  }
});

test("terminal links reveal workspace folders in Files", async ({ page }) => {
  const harness = await TerminalE2EHarness.create({ tempPrefix: "terminal-links-" });
  try {
    const folder = await mkdtemp(path.join(harness.tempRepo.path, "inside-"));
    await writeFile(path.join(folder, "nested-note.txt"), "Inside file contents");
    await followPrintedTerminalPath(page, harness, folder);
    await expectExplorerEntryVisible(page, "nested-note.txt");
  } finally {
    await harness.cleanup();
  }
});
