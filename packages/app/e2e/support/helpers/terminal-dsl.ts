import { closeCommandCenter } from "./command-center";
import type { TerminalDefaultColors } from "@getpaseo/protocol/messages";
import { expect, type Page } from "@playwright/test";
import type { TerminalActivity, TerminalActivityState } from "@getpaseo/protocol/terminal-activity";
import { createTempGitRepo } from "./workspace";
import {
  getTerminalBufferText,
  navigateToTerminal,
  setupDeterministicPrompt,
} from "./terminal-perf";
import { clickNewTerminal } from "./launcher";
import { connectSeedClient, type SeedDaemonClient } from "./seed-client";

interface TempRepo {
  path: string;
  cleanup: () => Promise<void>;
}

export interface TerminalInstance {
  id: string;
  name: string;
  cwd: string;
}

interface CreateTerminalInput {
  name: string;
  command?: string;
  args?: string[];
  defaultColors?: TerminalDefaultColors;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** The terminal on screen. Inactive tabs keep their surfaces mounted but hidden. */
export function visibleTerminal(page: Page) {
  return page.getByTestId("terminal-surface").filter({ visible: true });
}

export function terminalInput(page: Page) {
  return visibleTerminal(page).locator(".xterm-helper-textarea");
}

/** Tab chips have no tab role; the terminal id in their test id survives title loading. */
export function terminalTab(page: Page, terminalId: string) {
  return page.getByTestId(`workspace-tab-terminal_${terminalId}`).filter({ visible: true }).first();
}

export async function expectTerminalBufferLine(page: Page, line: string): Promise<void> {
  // A whole line, so the echo of the command that prints it cannot satisfy the wait.
  await expect
    .poll(async () => (await getTerminalBufferText(page)).split("\n"), { timeout: 10_000 })
    .toContain(line);
}

export class TerminalE2EHarness {
  readonly client: SeedDaemonClient;
  readonly tempRepo: TempRepo;
  readonly projectId: string;
  readonly workspaceId: string;
  private readonly otherWorkspaces: TerminalE2EHarness[] = [];
  private activeTerminalId: string | null = null;

  private constructor(input: {
    client: SeedDaemonClient;
    tempRepo: TempRepo;
    projectId: string;
    workspaceId: string;
  }) {
    this.client = input.client;
    this.tempRepo = input.tempRepo;
    this.projectId = input.projectId;
    this.workspaceId = input.workspaceId;
  }

  static async create(input: { tempPrefix: string }): Promise<TerminalE2EHarness> {
    const tempRepo = await createTempGitRepo(input.tempPrefix);
    const client = await connectSeedClient();
    const seedResult = await client.createWorkspace({
      source: { kind: "directory", path: tempRepo.path },
    });
    if (!seedResult.workspace) {
      await client.close().catch(() => {});
      await tempRepo.cleanup().catch(() => {});
      throw new Error(seedResult.error ?? "Failed to seed workspace");
    }
    return new TerminalE2EHarness({
      client,
      tempRepo,
      projectId: seedResult.workspace.projectId,
      workspaceId: seedResult.workspace.id,
    });
  }

  async cleanup(): Promise<void> {
    for (const workspace of this.otherWorkspaces) await workspace.cleanup();
    await this.client.removeProject(this.projectId).catch(() => {});
    await this.client.close().catch(() => {});
    await this.tempRepo.cleanup().catch(() => {});
  }

  async createTerminal(input: CreateTerminalInput): Promise<TerminalInstance> {
    const options = {
      ...(input.command || input.args ? { command: input.command, args: input.args } : {}),
      workspaceId: this.workspaceId,
      ...(input.defaultColors ? { defaultColors: input.defaultColors } : {}),
    };
    const result = await this.client.createTerminal(
      this.tempRepo.path,
      input.name,
      undefined,
      options,
    );
    if (!result.terminal) {
      throw new Error(`Failed to create terminal: ${result.error}`);
    }
    return result.terminal;
  }

  async listTerminalIds(): Promise<string[]> {
    const listed = await this.client.listTerminals(this.tempRepo.path, undefined, {
      workspaceId: this.workspaceId,
    });
    return listed.terminals.map((terminal) => terminal.id);
  }

  /** Opens a terminal from the New tab menu and returns the id the daemon gave it. */
  async openNewTerminal(page: Page): Promise<string> {
    const known = new Set(await this.listTerminalIds());
    await clickNewTerminal(page);
    let created: string[] = [];
    await expect
      .poll(
        async () => {
          created = (await this.listTerminalIds()).filter((id) => !known.has(id));
          return created.length;
        },
        { timeout: 15_000 },
      )
      .toBe(1);
    return created[0]!;
  }

  async waitForTerminalActivity(input: {
    terminalId: string;
    state: TerminalActivityState | null;
    attentionReason?: TerminalActivity["attentionReason"] | null;
    timeoutMs?: number;
  }): Promise<void> {
    const timeoutMs = input.timeoutMs ?? 10_000;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const result = await this.client.listTerminals(this.tempRepo.path, undefined, {
        workspaceId: this.workspaceId,
      });
      const terminal = result.terminals.find((entry) => entry.id === input.terminalId);
      const activity = terminal?.activity ?? null;
      const attentionMatches =
        input.attentionReason === undefined ||
        (activity?.attentionReason ?? null) === input.attentionReason;
      if ((activity?.state ?? null) === input.state && attentionMatches) {
        return;
      }
      await sleep(50);
    }
    const attentionSuffix =
      input.attentionReason === undefined
        ? ""
        : ` with attention ${input.attentionReason ?? "none"}`;
    throw new Error(
      `Timed out waiting for terminal ${input.terminalId} activity state ${input.state ?? "unknown"}${attentionSuffix}`,
    );
  }

  async killTerminal(terminalId: string): Promise<void> {
    await this.client.killTerminal(terminalId).catch(() => {});
  }

  /** Restarts the daemon in place, which keeps its terminals running. */
  async restartDaemon(): Promise<void> {
    await this.client.restartServer("Restart under an open terminal");
  }

  async openTerminal(page: Page, input: { terminalId: string }): Promise<void> {
    this.activeTerminalId = input.terminalId;
    await navigateToTerminal(page, {
      workspaceId: this.workspaceId,
      terminalId: input.terminalId,
    });
  }

  async createOtherWorkspace(): Promise<TerminalE2EHarness> {
    const workspace = await TerminalE2EHarness.create({
      tempPrefix: "terminal-workspace-focus-",
    });
    this.otherWorkspaces.push(workspace);
    return workspace;
  }

  async switchToWorkspaceByShortcut(page: Page): Promise<void> {
    const rows = page.locator('[data-testid^="sidebar-workspace-row-"]').filter({ visible: true });
    const rowIds = await rows.evaluateAll((elements) =>
      elements.map((element) => element.getAttribute("data-testid")),
    );
    const index = rowIds.findIndex((id) => id?.endsWith(`:${this.workspaceId}`)) + 1;
    expect(index).toBeGreaterThan(0);
    expect(index).toBeLessThanOrEqual(9);
    // Browser Alt+Digit routes the same workspace action as desktop Cmd+Digit.
    await page.keyboard.press(`Alt+${index}`);
    await expect(page).toHaveURL(new RegExp(`/workspace/${this.workspaceId}`));
  }

  async returnToTerminalUnderCommandCenter(page: Page) {
    const first = await this.createTerminal({ name: "overlay-first" });
    const other = await this.createOtherWorkspace();
    const second = await other.createTerminal({ name: "overlay-second" });
    await this.openTerminal(page, { terminalId: first.id });
    await other.openTerminal(page, { terminalId: second.id });
    await this.switchToWorkspaceByShortcut(page);
    await this.expectTerminalFocused(page);
    // Workspace shortcuts replace the current route; preserve an in-app history entry.
    await page.evaluate(() =>
      window.history.pushState(window.history.state, "", window.location.href),
    );
    await other.switchToWorkspaceByShortcut(page);
    await other.expectTerminalFocused(page);
    await page.getByTestId("sidebar-search").press("Enter");
    const overlay = page.getByTestId("command-center-panel");
    await expect(overlay.getByTestId("command-center-input")).toBeFocused();
    await page.goBack();
    await expect(page).toHaveURL(new RegExp(`/workspace/${this.workspaceId}`));
    return { first, overlay };
  }

  async closeOverlayAndFocusButtonBeforeRetry(page: Page): Promise<void> {
    // Give the browser clock a fixed origin before pausing it in the future.
    await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
    await page.clock.pauseAt(new Date("2026-01-01T00:01:00Z"));
    await closeCommandCenter(page);
    await page.getByTestId("sidebar-settings").focus();
    // Drain the deferred frame and the emulator's full 1.5s focus retry window.
    await page.clock.runFor(2_000);
    await page.clock.resume();
  }

  async expectTerminalFocused(page: Page, terminalId = this.activeTerminalId): Promise<void> {
    if (terminalId) {
      // Wait for this workspace's terminal tab to be visible so an unscoped focus check cannot
      // match the outgoing workspace's terminal before the deferred deck switch commits.
      await expect(terminalTab(page, terminalId)).toBeVisible();
    }
    await expect(
      this.terminalSurface(page).filter({ visible: true }).locator(":focus"),
    ).toHaveCount(1);
  }

  async typeCommandAndExpectOutput(
    page: Page,
    input: { terminalId: string; command: string; output: string },
  ): Promise<void> {
    await page.keyboard.type(input.command);
    await page.keyboard.press("Enter");
    await expect
      .poll(async () => (await this.client.captureTerminal(input.terminalId)).lines)
      .toContain(input.output);
  }

  terminalSurface(page: Page) {
    return page.locator('[data-testid="terminal-surface"]');
  }

  async setupPrompt(page: Page, sentinel?: string): Promise<void> {
    await setupDeterministicPrompt(page, sentinel);
  }
}

export async function withTerminalInApp<T>(
  page: Page,
  harness: TerminalE2EHarness,
  input: { name: string },
  fn: (terminal: TerminalInstance) => Promise<T>,
): Promise<T> {
  const terminal = await harness.createTerminal({ name: input.name });
  try {
    await harness.openTerminal(page, { terminalId: terminal.id });
    return await fn(terminal);
  } finally {
    await harness.killTerminal(terminal.id);
  }
}
