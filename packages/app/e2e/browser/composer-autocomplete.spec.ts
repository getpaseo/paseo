import { expect, test, type Page } from "../support/fixtures";
import {
  attachFileFromMenu,
  composerLocator,
  expectComposerVisible,
  expectComposerText,
  selectComposerDraftRange,
  moveComposerCaretAndPressBeforeRender,
  readComposerSelection,
  typeInComposerAndClickBeforeRender,
} from "../support/helpers/composer";
import {
  openAgentRoute,
  seedMockAgentWorkspace,
  type MockAgentWorkspace,
} from "../support/helpers/mock-agent";
import { expectWorkspaceTabVisible } from "../support/helpers/archive-tab";
import { daemonWsRoutePattern } from "../support/helpers/daemon-port";
import { decodeWsTextFrame, parseWsJsonFrame } from "../support/helpers/ws-frames";
import { getServerId } from "../support/helpers/server-id";
import {
  switchWorkspaceViaSidebar,
  waitForSidebarHydration,
} from "../support/helpers/workspace-ui";
import {
  expectMobileAgentSidebarHidden,
  expectMobileAgentSidebarVisible,
  openMobileAgentSidebar,
} from "../support/helpers/sidebar";
import { swipeTouchHorizontal } from "../support/helpers/settings";
import {
  expectNewWorkspaceProjectSelected,
  openGlobalNewWorkspaceComposer,
  openStartingRefPicker,
  selectBranchInPicker,
  selectWorkspaceIsolation,
} from "../support/helpers/new-workspace";
import { gotoAppShell } from "../support/helpers/app";
import {
  ensureExplorerSidebar,
  ensureWorkspaceAgentPaneVisible,
} from "../support/helpers/workspace-tabs";
import { seedWorkspace } from "../support/helpers/seed-client";

const TEST_COMMANDS = [
  {
    name: "tdd",
    description: "Write a red test, verify it fails for the right reason, implement to green",
    argumentHint: "",
  },
  {
    name: "help",
    description: "Show help for the current agent session and available slash commands",
    argumentHint: "",
  },
  {
    name: "hello",
    description: "Insert a friendly greeting prompt into the current composer",
    argumentHint: "",
  },
  {
    name: "heapdump",
    description: "Dump the JavaScript heap for local desktop debugging",
    argumentHint: "",
  },
  {
    name: "health",
    description: "Show runtime health checks and connection diagnostics",
    argumentHint: "",
  },
  {
    name: "history",
    description: "Summarize recent session history",
    argumentHint: "",
  },
  {
    name: "handoff",
    description: "Prepare a complete handoff note for another agent",
    argumentHint: "[agent]",
  },
  {
    name: "hover",
    description: "Audit hover behavior in desktop web surfaces",
    argumentHint: "",
  },
  {
    name: "harness",
    description: "Inspect the local test harness configuration",
    argumentHint: "",
  },
  {
    name: "hydrate",
    description: "Refresh persisted state used by the current workspace",
    argumentHint: "",
  },
  {
    name: "highlight",
    description: "Highlight important changes in the active diff",
    argumentHint: "",
  },
  {
    name: "home",
    description: "Navigate back to the workspace home surface",
    argumentHint: "",
  },
  {
    name: "host",
    description: "Inspect host connection metadata",
    argumentHint: "",
  },
  {
    name: "review",
    description: "Review the current change",
    argumentHint: "",
    kind: "skill",
  },
] as const;

interface PopoverFrame {
  exists: boolean;
  top: number;
  bottom: number;
  height: number;
  opacity: number;
  display: string;
  visibility: string;
  timestamp: number;
}

interface PopoverFrameRecorderWindow extends Window {
  __composerAutocompleteFrames?: PopoverFrame[];
  __stopComposerAutocompleteFrameRecorder?: () => void;
}

interface ListCommandsReply {
  commands: readonly { name: string; description: string; argumentHint: string; kind?: string }[];
  error: string | null;
}

const TEST_COMMANDS_REPLY: ListCommandsReply = { commands: TEST_COMMANDS, error: null };

/**
 * Rewrites every `list_commands_response` with `reply()`. A reply that returns a promise holds
 * the response until it settles, standing in for a slow host.
 */
async function installListCommandsStub(
  page: Page,
  reply: () => ListCommandsReply | Promise<ListCommandsReply> = () => TEST_COMMANDS_REPLY,
  options?: {
    onClientMessage?: (message: string | Buffer, forward: () => void) => void;
  },
): Promise<void> {
  await page.routeWebSocket(daemonWsRoutePattern(), (ws) => {
    const server = ws.connectToServer();

    ws.onMessage((message) => {
      if (options?.onClientMessage) {
        options.onClientMessage(message, () => server.send(message));
        return;
      }
      server.send(message);
    });

    server.onMessage((message) => {
      const parsed = parseWsJsonFrame<{
        type?: string;
        message?: {
          type?: string;
          payload?: {
            commands?: unknown;
            error?: string | null;
          };
        };
      }>(message);
      const payload = parsed?.message?.payload;
      if (
        parsed?.type === "session" &&
        parsed.message?.type === "list_commands_response" &&
        payload
      ) {
        const send = (result: ListCommandsReply) => {
          payload.commands = result.commands;
          payload.error = result.error;
          ws.send(JSON.stringify(parsed));
        };
        const result = reply();
        if (result instanceof Promise) void result.then(send);
        else send(result);
        return;
      }

      ws.send(message);
    });
  });
}

async function holdWorkspaceCreateWithCommandsStub(page: Page): Promise<{ release: () => void }> {
  let release: (() => void) | null = null;
  await installListCommandsStub(page, undefined, {
    onClientMessage(message, forward) {
      const text = decodeWsTextFrame(message);
      if (text !== null && text.includes('"workspace.create.request"')) {
        release = forward;
        return;
      }
      forward();
    },
  });
  return {
    release: () => {
      release?.();
    },
  };
}

function createHeldReply(): {
  reply: () => Promise<ListCommandsReply>;
  release: () => void;
} {
  let release = () => {};
  const held = new Promise<ListCommandsReply>((resolve) => {
    release = () => resolve(TEST_COMMANDS_REPLY);
  });
  return { reply: () => held, release };
}

async function openAppWideNewWorkspace(page: Page): Promise<void> {
  await page.getByTestId("sidebar-global-new-workspace").first().click();
  await page.waitForURL((url) => url.pathname === "/new", { timeout: 30_000 });
}

async function openSettingsThenBackToWorkspace(page: Page): Promise<void> {
  await page.getByTestId("sidebar-settings").filter({ visible: true }).first().click();
  await expect(page).toHaveURL(/\/settings\/general$/, { timeout: 30_000 });
  await page.getByTestId("settings-back-to-workspace").click();
  await page.waitForURL((url) => url.pathname.includes("/workspace/"), { timeout: 30_000 });
}

async function expectSingleCurrentWorkspaceDeckEntry(
  page: Page,
  input: { expectedDeckEntryCount: number; serverId: string; workspaceId: string },
): Promise<void> {
  const summary = await page
    .locator('[data-testid^="workspace-deck-entry-"]')
    .evaluateAll((elements, target) => {
      const currentTestId = `workspace-deck-entry-${target.serverId}:${target.workspaceId}`;
      const entries = elements.map((element) => {
        const rect = element.getBoundingClientRect();
        return {
          testId: element.getAttribute("data-testid"),
          hasLayout: rect.width > 0 && rect.height > 0,
        };
      });
      const currentEntries = entries.filter((entry) => entry.testId === currentTestId);
      return {
        totalDeckEntryCount: entries.length,
        currentWorkspaceEntryCount: currentEntries.length,
        visibleCurrentWorkspaceEntryCount: currentEntries.filter((entry) => entry.hasLayout).length,
        hiddenCurrentWorkspaceEntryCount: currentEntries.filter((entry) => !entry.hasLayout).length,
      };
    }, input);

  expect(summary).toEqual({
    totalDeckEntryCount: input.expectedDeckEntryCount,
    currentWorkspaceEntryCount: 1,
    visibleCurrentWorkspaceEntryCount: 1,
    hiddenCurrentWorkspaceEntryCount: 0,
  });
}

async function openReadyMockAgent(
  page: Page,
  options?: { expectWorkspaceTab?: boolean },
): Promise<{
  cleanup: () => Promise<void>;
}> {
  const session = await seedMockAgentWorkspace({
    repoPrefix: "autocomplete-popover-",
    title: "Autocomplete popover regression",
  });

  try {
    await openAgentRoute(page, session);
    if (options?.expectWorkspaceTab !== false) {
      await expectWorkspaceTabVisible(page, session.agentId);
    }
    await expectComposerVisible(page);
    return { cleanup: session.cleanup };
  } catch (error) {
    await session.cleanup();
    throw error;
  }
}

async function visiblePopoverBox(
  page: Page,
): Promise<{ top: number; bottom: number; height: number }> {
  const popover = page.getByTestId("composer-autocomplete-popover");
  await expect(popover).toBeVisible({ timeout: 30_000 });
  await expect
    .poll(
      async () =>
        popover.evaluate((element) => {
          const style = window.getComputedStyle(element);
          return Number(style.opacity);
        }),
      { timeout: 30_000 },
    )
    .toBeGreaterThan(0.95);
  const box = await popover.boundingBox();
  if (!box) {
    throw new Error("Autocomplete popover did not produce a bounding box.");
  }
  return {
    top: box.y,
    bottom: box.y + box.height,
    height: box.height,
  };
}

async function startPopoverFrameRecorder(page: Page): Promise<void> {
  await page.evaluate(() => {
    const win = window as PopoverFrameRecorderWindow;
    win.__composerAutocompleteFrames = [];
    let active = true;

    const record = () => {
      if (!active) return;

      const element = document.querySelector('[data-testid="composer-autocomplete-popover"]');
      if (element instanceof HTMLElement) {
        const rect = element.getBoundingClientRect();
        const style = window.getComputedStyle(element);
        win.__composerAutocompleteFrames?.push({
          exists: true,
          top: rect.top,
          bottom: rect.bottom,
          height: rect.height,
          opacity: Number(style.opacity),
          display: style.display,
          visibility: style.visibility,
          timestamp: performance.now(),
        });
      } else {
        win.__composerAutocompleteFrames?.push({
          exists: false,
          top: 0,
          bottom: 0,
          height: 0,
          opacity: 0,
          display: "none",
          visibility: "hidden",
          timestamp: performance.now(),
        });
      }

      window.requestAnimationFrame(record);
    };

    win.__stopComposerAutocompleteFrameRecorder = () => {
      active = false;
    };
    window.requestAnimationFrame(record);
  });
}

async function stopPopoverFrameRecorder(page: Page): Promise<PopoverFrame[]> {
  return page.evaluate(() => {
    const win = window as PopoverFrameRecorderWindow;
    win.__stopComposerAutocompleteFrameRecorder?.();
    return win.__composerAutocompleteFrames ?? [];
  });
}

function visiblePopoverFrames(frames: PopoverFrame[]): PopoverFrame[] {
  return frames.filter(
    (frame) =>
      frame.exists &&
      frame.height > 0 &&
      frame.opacity > 0.95 &&
      frame.display !== "none" &&
      frame.visibility !== "hidden",
  );
}

function formatFrame(frame: PopoverFrame | undefined): string {
  if (!frame) return "none";
  return JSON.stringify({
    top: Math.round(frame.top),
    bottom: Math.round(frame.bottom),
    height: Math.round(frame.height),
    opacity: frame.opacity,
  });
}

function expectPopoverFramesStable(frames: PopoverFrame[]): void {
  const visibleFrames = visiblePopoverFrames(frames);
  expect(visibleFrames.length).toBeGreaterThan(0);

  const finalFrame = visibleFrames[visibleFrames.length - 1];
  const jumpingFrame = visibleFrames.find(
    (frame) =>
      Math.abs(frame.top - finalFrame.top) > 4 ||
      Math.abs(frame.bottom - finalFrame.bottom) > 4 ||
      Math.abs(frame.height - finalFrame.height) > 4,
  );

  expect(
    jumpingFrame,
    `expected first visible popover paint to be stable; first=${formatFrame(
      visibleFrames[0],
    )} jumping=${formatFrame(jumpingFrame)} final=${formatFrame(finalFrame)}`,
  ).toBeUndefined();
}

function recordCommandRequestsByAgentId(page: Page): string[] {
  const requests: string[] = [];
  const record = ({ payload }: { payload: string | Buffer }) => {
    const text = decodeWsTextFrame(payload);
    if (text === null || !text.includes("list_commands_request")) return;
    if (!text.includes("draftConfig")) requests.push(text);
  };
  page.on("websocket", (socket) => socket.on("framesent", record));
  return requests;
}

function expectPopoverDoesNotDisappearAfterFirstVisible(frames: PopoverFrame[]): void {
  const firstVisibleIndex = frames.findIndex(
    (frame) =>
      frame.exists &&
      frame.height > 0 &&
      frame.opacity > 0.95 &&
      frame.display !== "none" &&
      frame.visibility !== "hidden",
  );
  expect(firstVisibleIndex).toBeGreaterThanOrEqual(0);

  const hiddenFrame = frames
    .slice(firstVisibleIndex)
    .find((frame) => !frame.exists || frame.opacity < 0.95);
  expect(
    hiddenFrame,
    `expected mounted popover to stay visible while filtering; hidden=${formatFrame(hiddenFrame)}`,
  ).toBeUndefined();
}

function autocompletePopover(page: Page) {
  return page.getByTestId("composer-autocomplete-popover").filter({ visible: true });
}

/**
 * Opens the menu with `typed` and clicks the suggestion named `name`. The menu keeps the previous
 * query's rows until the new ones arrive, so Tab could pick a row from the shorter query.
 */
async function pickSuggestion(page: Page, typed: string, name: string): Promise<void> {
  await page.keyboard.type(typed, { delay: 40 });
  const suggestion = autocompletePopover(page).getByText(name, { exact: true }).first();
  await expect(suggestion).toBeVisible({ timeout: 30_000 });
  await suggestion.click();
}

function composerPill(page: Page, label: string) {
  return composerLocator(page).getByTestId("composer-token-pill").filter({ hasText: label });
}

/** The window x of the last `/` typed in the composer, or null while it has no box. */
async function lastSlashLeft(page: Page): Promise<number | null> {
  return composerLocator(page).evaluate((composer) => {
    const walker = document.createTreeWalker(composer, NodeFilter.SHOW_TEXT);
    let slash: { node: Text; offset: number } | null = null;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.textContent ?? "";
      const offset = text.lastIndexOf("/");
      if (offset >= 0 && node instanceof Text) slash = { node, offset };
    }
    if (!slash) return null;
    const range = document.createRange();
    range.setStart(slash.node, slash.offset);
    range.setEnd(slash.node, slash.offset + 1);
    const box = range.getBoundingClientRect();
    return box.width > 0 ? box.left : null;
  });
}

/** The window x where the content of the menu row labelled `name` starts: its icon. */
async function rowContentLeft(page: Page, name: string): Promise<number | null> {
  // A row's accessible name is its label, then its description when it has one.
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const row = autocompletePopover(page).getByLabel(new RegExp(`^${escapedName}(, .*)?$`));
  const icon = await row.getByTestId("composer-autocomplete-row-icon").boundingBox();
  return icon?.x ?? null;
}

/**
 * How far the content of the menu row `name` starts from the slash that opened the menu, or null
 * while either has no box, so a poll retries through a layout change.
 */
async function rowDistanceFromSlash(page: Page, name: string): Promise<number | null> {
  const row = await rowContentLeft(page, name);
  const slash = await lastSlashLeft(page);
  if (row === null || slash === null) return null;
  return Math.abs(row - slash);
}

/**
 * How far the open menu's left edge sits from the composer's, or null while either has no box, so a
 * poll retries through a layout change.
 */
async function menuOffsetFromComposer(page: Page): Promise<number | null> {
  const menu = await autocompletePopover(page).boundingBox();
  const composer = await composerLocator(page).boundingBox();
  if (!menu || !composer) return null;
  return menu.x - composer.x;
}

/**
 * Fills the composer with `lines`, then a last line whose `/r` sits within 160 px of the composer's
 * right edge, so a growing search wraps the slash. Returns the slash's window x.
 */
async function placeSlashNearLineEnd(page: Page, lines: string): Promise<number> {
  const composer = await composerLocator(page).boundingBox();
  if (!composer) throw new Error("The composer has no box");
  let filler = "";
  let slash: number | null = null;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    await composerLocator(page).fill(`${lines}\nplease ${filler} /r`);
    await expect(autocompletePopover(page).getByText("/review", { exact: true })).toBeVisible({
      timeout: 30_000,
    });
    slash = await lastSlashLeft(page);
    if (slash !== null && composer.x + composer.width - slash < 160) return slash;
    filler += "xxxx";
  }
  throw new Error(
    `The slash never reached the line end: slash at ${slash}, composer right edge at ${composer.x + composer.width}`,
  );
}

/** Checks the content of the menu row `name` starts at the slash that opened the menu. */
async function expectMenuAtSlash(page: Page, name: string): Promise<void> {
  await expect.poll(() => rowDistanceFromSlash(page, name)).toBeLessThanOrEqual(2);
}

async function composerLeft(page: Page): Promise<number | null> {
  const composer = await composerLocator(page).boundingBox();
  return composer?.x ?? null;
}

test.describe("Composer autocomplete", () => {
  test("leaves a pill for a picked file and skill and sends their source text", async ({
    page,
  }) => {
    await installListCommandsStub(page);
    const session = await seedMockAgentWorkspace({
      repoPrefix: "composer-pills-",
      title: "Composer pills",
      repo: { files: [{ path: "docs/release notes.md", content: "# Notes\n" }] },
    });
    try {
      await openAgentRoute(page, session);
      await expect(composerLocator(page)).toBeEditable({ timeout: 30_000 });
      await composerLocator(page).click();

      await test.step("a picked file becomes a pill that reads as its quoted path", async () => {
        await pickSuggestion(page, "Read @release", "docs/release notes.md");
        await expectComposerText(page, 'Read @"docs/release notes.md" ');
        await expect(composerPill(page, "release notes.md")).toBeVisible();
      });

      await test.step("one Backspace removes the whole pill", async () => {
        await page.keyboard.press("Backspace");
        await expectComposerText(page, 'Read @"docs/release notes.md"');
        await page.keyboard.press("Backspace");
        await expectComposerText(page, "Read ");
        await expect(composerLocator(page).getByTestId("composer-token-pill")).toHaveCount(0);
        await pickSuggestion(page, "@release", "docs/release notes.md");
        await expectComposerText(page, 'Read @"docs/release notes.md" ');
      });

      await test.step("the menu opens at the slash on a wide layout", async () => {
        await page.keyboard.type("then /rev", { delay: 40 });
        await expect(autocompletePopover(page).getByText("/review", { exact: true })).toBeVisible({
          timeout: 30_000,
        });
        await expectMenuAtSlash(page, "/review");
        await page.keyboard.press("Tab");
      });

      await test.step("a picked skill becomes a pill", async () => {
        await expectComposerText(page, 'Read @"docs/release notes.md" then /review ');
        await expect(composerPill(page, "/review")).toBeVisible();
      });

      await test.step("the agent receives the source text", async () => {
        await page.keyboard.type("it");
        await page.keyboard.press("Enter");
        await expect(
          page
            .getByTestId("user-message")
            .filter({ hasText: 'Read @"docs/release notes.md" then /review it' }),
        ).toBeVisible({ timeout: 30_000 });
        await expectComposerText(page, "");
      });

      await test.step("the host kept the same text", async () => {
        await page.reload();
        const message = page.getByTestId("user-message");
        const timestamp = message.getByTestId("user-message-timestamp");
        await expect(timestamp).toBeAttached({ timeout: 30_000 });
        // The whole message is the sent source followed by its timestamp, nothing more.
        await expect(message).toHaveText(
          `Read @"docs/release notes.md" then /review it${await timestamp.textContent()}`,
        );
      });
    } finally {
      await session.cleanup();
    }
  });

  test("keeps the caret after a file picked in the middle of a draft", async ({ page }) => {
    const session = await seedMockAgentWorkspace({
      repoPrefix: "composer-pick-middle-",
      title: "Composer pick in the middle",
      repo: { files: [{ path: "docs/release notes.md", content: "# Notes\n" }] },
    });
    try {
      await openAgentRoute(page, session);
      await expect(composerLocator(page)).toBeEditable({ timeout: 30_000 });
      await composerLocator(page).click();
      await page.keyboard.type("Read @re tomorrow", { delay: 40 });
      for (let step = 0; step < " tomorrow".length; step += 1) {
        await page.keyboard.press("ArrowLeft");
      }

      const suggestion = autocompletePopover(page)
        .getByText("docs/release notes.md", { exact: true })
        .first();
      await expect(suggestion).toBeVisible({ timeout: 30_000 });
      await suggestion.click();

      const picked = 'Read @"docs/release notes.md" ';
      await expectComposerText(page, `${picked}tomorrow`);
      await expect
        .poll(() => readComposerSelection(page))
        .toEqual({ start: picked.length, end: picked.length });
    } finally {
      await session.cleanup();
    }
  });

  test("inserts suggested commands from assistant messages without sending", async ({ page }) => {
    const requests = recordCommandRequestsByAgentId(page);
    const session = await seedMockAgentWorkspace({
      repoPrefix: "suggested-command-",
      title: "Suggested commands",
      initialPrompt: "Suggest `/mock` without running it",
      featureValues: { mockAssistantResponse: "Try `/mock` or [Run mock](/mock)." },
    });
    try {
      await openAgentRoute(page, session);
      const message = page.getByTestId("assistant-message").filter({ hasText: "Run mock" });
      await expect(message).toBeVisible();
      await expect(page.getByTestId("user-message").getByRole("link")).toHaveCount(0);
      await expect.poll(() => requests.length).toBe(1);
      await attachFileFromMenu(page, {
        name: "note.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("attachment"),
      });
      await expect(page.getByTestId("composer-file-attachment-pill")).toContainText("note.txt");
      await message.getByRole("link", { name: "/mock", exact: true }).click();
      await expectComposerText(page, "/mock ");
      await expect(
        page.getByTestId("composer-autocomplete-popover").filter({ visible: true }),
      ).toHaveCount(0);
      await expect(composerLocator(page)).toBeFocused();
      await message.getByRole("link", { name: "Run mock" }).click();
      await expectComposerText(page, "/mock /mock ");
      await expect(
        page.getByTestId("composer-autocomplete-popover").filter({ visible: true }),
      ).toHaveCount(0);
      await expect(composerLocator(page)).toBeFocused();
      await expect(page.getByTestId("composer-file-attachment-pill")).toContainText("note.txt");
      await composerLocator(page).fill("draft");
      await selectComposerDraftRange(page, 0, 0);
      await message.getByRole("link", { name: "/mock", exact: true }).click();
      await composerLocator(page).pressSequentially("argument");
      await expectComposerText(page, "draft /mock argument");
      await composerLocator(page).fill("/");
      await expect(
        page.getByTestId("composer-autocomplete-popover").filter({ visible: true }),
      ).toContainText("/mock");
      expect(requests).toHaveLength(1);
    } finally {
      await session.cleanup();
    }
  });

  test("shows autocomplete after closing the New Workspace branch picker and hides it while submitting", async ({
    page,
  }) => {
    const heldCreate = await holdWorkspaceCreateWithCommandsStub(page);

    const seeded = await seedWorkspace({ repoPrefix: "autocomplete-branch-picker-" });
    try {
      await gotoAppShell(page);
      await waitForSidebarHydration(page);
      await openGlobalNewWorkspaceComposer(page);

      const input = composerLocator(page);
      await expect(input).toBeEditable({ timeout: 30_000 });
      await selectWorkspaceIsolation(page, "worktree");
      await expect(page.getByTestId("new-workspace-ref-picker-trigger")).toBeVisible({
        timeout: 30_000,
      });

      await openStartingRefPicker(page);
      await selectBranchInPicker(page, "main");
      await expect(input).toBeFocused();

      await page.keyboard.type("/h");
      const popover = page.getByTestId("composer-autocomplete-popover");
      await expect(popover.getByText("/help", { exact: true }).first()).toBeVisible({
        timeout: 30_000,
      });

      // Submitting while locked hides the autocomplete popover instead of leaving it over loading.
      await page.getByTestId("workspace-create-submit").click();
      await expect(input).not.toBeEditable({ timeout: 10_000 });
      await expect(popover).toHaveCount(0);
    } finally {
      heldCreate.release();
      await seeded.cleanup();
    }
  });

  test("keeps New workspace off the running-agent command list before a project is chosen", async ({
    page,
  }) => {
    const commandRequestsByAgentId = recordCommandRequestsByAgentId(page);

    await page.goto("/new");
    await expectNewWorkspaceProjectSelected(page, "Choose project");
    await composerLocator(page).fill("/");

    const popover = page
      .getByTestId("composer-autocomplete-popover")
      .filter({ visible: true })
      .first();
    await expect(popover).toContainText("Choose a project to see commands", { timeout: 30_000 });
    await expect(popover).not.toContainText("/clear");
    await expect(popover).not.toContainText("/exit");
    expect(commandRequestsByAgentId).toEqual([]);
  });

  test("stays visible after returning from app-wide routes", async ({ page }) => {
    await installListCommandsStub(page);
    const serverId = getServerId();
    const sessions: MockAgentWorkspace[] = [];

    try {
      sessions.push(
        await seedMockAgentWorkspace({
          repoPrefix: "autocomplete-new-route-a-",
          title: "Autocomplete new route A",
        }),
      );
      sessions.push(
        await seedMockAgentWorkspace({
          repoPrefix: "autocomplete-new-route-b-",
          title: "Autocomplete new route B",
        }),
      );
      sessions.push(
        await seedMockAgentWorkspace({
          repoPrefix: "autocomplete-new-route-c-",
          title: "Autocomplete new route C",
        }),
      );

      const [first, second, third] = sessions;

      await openAgentRoute(page, first);
      await expectComposerVisible(page, { timeout: 30_000 });

      await openAppWideNewWorkspace(page);
      await switchWorkspaceViaSidebar({ page, serverId, workspaceId: second.workspaceId });
      await expectComposerVisible(page, { timeout: 30_000 });
      await expectSingleCurrentWorkspaceDeckEntry(page, {
        expectedDeckEntryCount: 2,
        serverId,
        workspaceId: second.workspaceId,
      });

      await openSettingsThenBackToWorkspace(page);
      await expectComposerVisible(page, { timeout: 30_000 });
      await expectSingleCurrentWorkspaceDeckEntry(page, {
        expectedDeckEntryCount: 2,
        serverId,
        workspaceId: second.workspaceId,
      });

      await page.getByTestId("sidebar-schedules").click();
      await expect(page).toHaveURL(/\/schedules$/, { timeout: 30_000 });
      await switchWorkspaceViaSidebar({ page, serverId, workspaceId: third.workspaceId });
      await expectComposerVisible(page, { timeout: 30_000 });
      await expectSingleCurrentWorkspaceDeckEntry(page, {
        expectedDeckEntryCount: sessions.length,
        serverId,
        workspaceId: third.workspaceId,
      });

      await openAppWideNewWorkspace(page);
      await switchWorkspaceViaSidebar({ page, serverId, workspaceId: first.workspaceId });
      await expectComposerVisible(page, { timeout: 30_000 });
      await expectSingleCurrentWorkspaceDeckEntry(page, {
        expectedDeckEntryCount: sessions.length,
        serverId,
        workspaceId: first.workspaceId,
      });

      await composerLocator(page).fill("/");
      const popover = page
        .getByTestId("composer-autocomplete-popover")
        .filter({ hasText: "/help", visible: true })
        .first();
      await expect(popover).toBeInViewport({ timeout: 30_000 });
    } finally {
      await Promise.allSettled(sessions.map((session) => session.cleanup()));
    }
  });

  test("does not flash at the wrong position on the first slash command paint", async ({
    page,
  }) => {
    await installListCommandsStub(page);
    const agent = await openReadyMockAgent(page);

    try {
      const input = composerLocator(page);
      await expect(input).toBeEditable({ timeout: 30_000 });
      await input.click();

      await startPopoverFrameRecorder(page);
      await page.keyboard.type("/");
      await expect(page.getByText("/help", { exact: true })).toBeVisible({ timeout: 30_000 });
      await page.waitForTimeout(250);
      const frames = await stopPopoverFrameRecorder(page);

      expectPopoverFramesStable(frames);
    } finally {
      await agent.cleanup();
    }
  });

  test("does not jump when deleting a slash command search", async ({ page }) => {
    await installListCommandsStub(page);
    const agent = await openReadyMockAgent(page);

    try {
      const input = composerLocator(page);
      await expect(input).toBeEditable({ timeout: 30_000 });

      // `/hea` lists two commands and `/he` enough to reach the height cap, so the list grows.
      await input.fill("/hea");
      const popover = page.getByTestId("composer-autocomplete-popover");
      await expect(popover.getByText("/heapdump", { exact: true }).first()).toBeVisible({
        timeout: 30_000,
      });
      const beforeDelete = await visiblePopoverBox(page);

      await input.press("Backspace");
      await expectComposerText(page, "/he");
      await expect(popover.getByText("/hello", { exact: true }).first()).toBeVisible({
        timeout: 30_000,
      });
      const afterDelete = await visiblePopoverBox(page);

      expect(Math.abs(afterDelete.bottom - beforeDelete.bottom)).toBeLessThanOrEqual(4);
      expect(afterDelete.height).toBeGreaterThan(beforeDelete.height);
    } finally {
      await agent.cleanup();
    }
  });

  test("shrinks to filtered slash command results without moving the bottom edge", async ({
    page,
  }) => {
    await installListCommandsStub(page);
    const agent = await openReadyMockAgent(page);

    try {
      const input = composerLocator(page);
      await expect(input).toBeEditable({ timeout: 30_000 });

      await input.fill("/");
      const popover = page.getByTestId("composer-autocomplete-popover");
      await expect(popover.getByText("/help", { exact: true }).first()).toBeVisible({
        timeout: 30_000,
      });
      const allCommands = await visiblePopoverBox(page);

      await input.fill("/tdd");
      await expect(popover.getByText("/tdd", { exact: true }).first()).toBeVisible({
        timeout: 30_000,
      });
      const oneCommand = await visiblePopoverBox(page);

      expect(Math.abs(oneCommand.bottom - allCommands.bottom)).toBeLessThanOrEqual(4);
      expect(oneCommand.height).toBeLessThan(allCommands.height - 40);
    } finally {
      await agent.cleanup();
    }
  });

  test("stays visible while filtering slash command results", async ({ page }) => {
    await installListCommandsStub(page);
    const agent = await openReadyMockAgent(page);

    try {
      const input = composerLocator(page);
      await expect(input).toBeEditable({ timeout: 30_000 });

      await input.fill("/");
      const popover = page.getByTestId("composer-autocomplete-popover");
      await expect(popover.getByText("/help", { exact: true }).first()).toBeVisible({
        timeout: 30_000,
      });

      await startPopoverFrameRecorder(page);
      await page.keyboard.type("tdd", { delay: 40 });
      await expect(popover.getByText("/tdd", { exact: true }).first()).toBeVisible({
        timeout: 30_000,
      });
      await page.waitForTimeout(250);
      const frames = await stopPopoverFrameRecorder(page);

      expectPopoverDoesNotDisappearAfterFirstVisible(frames);
    } finally {
      await agent.cleanup();
    }
  });

  test("uses the live cursor when accepting a slash command", async ({ page }) => {
    await installListCommandsStub(page);
    const agent = await openReadyMockAgent(page);

    try {
      const input = composerLocator(page);
      await expect(input).toBeEditable({ timeout: 30_000 });
      await input.fill("/");
      // Type at a person's pace: the editor reads a caret jump to the start in the moment after
      // focus as the browser's focus reset and keeps the caret where it was.
      await page.keyboard.type("tdd", { delay: 100 });
      await expect(
        page
          .getByTestId("composer-autocomplete-popover")
          .getByText("/tdd", { exact: true })
          .first(),
      ).toBeVisible({ timeout: 30_000 });

      await moveComposerCaretAndPressBeforeRender(page, { offset: 0, key: "Tab" });

      await expectComposerText(page, "/tdd");
      expect(await readComposerSelection(page)).toEqual({ start: 0, end: 0 });
    } finally {
      await agent.cleanup();
    }
  });

  test("uses the live input when clicking a slash command", async ({ page }) => {
    await installListCommandsStub(page);
    const agent = await openReadyMockAgent(page);

    try {
      const input = composerLocator(page);
      await expect(input).toBeEditable({ timeout: 30_000 });
      await input.fill("/td");
      const option = page
        .getByTestId("composer-autocomplete-popover")
        .getByText("/tdd", { exact: true })
        .first();
      await expect(option).toBeVisible({ timeout: 30_000 });

      await typeInComposerAndClickBeforeRender(page, {
        edit: { text: "/tdd suffix", caret: 4 },
        click: option,
      });

      await expectComposerText(page, "/tdd suffix");
    } finally {
      await agent.cleanup();
    }
  });

  test("stays anchored to the composer when the desktop sidebar is open", async ({ page }) => {
    await installListCommandsStub(page);
    const agent = await openReadyMockAgent(page);

    try {
      await expect(page.getByTestId("sidebar-search")).toBeVisible({ timeout: 30_000 });
      const input = composerLocator(page);
      await expect(input).toBeEditable({ timeout: 30_000 });

      await input.fill("/");
      const popover = page.getByTestId("composer-autocomplete-popover");
      await expect(popover.getByText("/help", { exact: true }).first()).toBeVisible({
        timeout: 30_000,
      });

      const composerBox = await page.getByTestId("message-input-root").boundingBox();
      const popoverBox = await popover.boundingBox();
      expect(composerBox).not.toBeNull();
      expect(popoverBox).not.toBeNull();

      // The `/` opens the menu at the composer's leading edge. On a wide layout the menu lines up
      // with the trigger instead of spanning the composer, and stays inside it.
      expect(Math.abs(popoverBox!.x - composerBox!.x)).toBeLessThanOrEqual(4);
      expect(popoverBox!.width).toBeLessThan(composerBox!.width - 40);
      expect(popoverBox!.x + popoverBox!.width).toBeLessThanOrEqual(
        composerBox!.x + composerBox!.width + 4,
      );
    } finally {
      await agent.cleanup();
    }
  });

  test("follows the composer and its trigger when Explorer closes in a wide window", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1928, height: 1044 });
    await installListCommandsStub(page);
    const agent = await openReadyMockAgent(page);

    try {
      await ensureExplorerSidebar(page);
      const input = composerLocator(page);
      await expect(input).toBeEditable({ timeout: 30_000 });
      await input.click();
      await page.keyboard.type("please /rev", { delay: 40 });
      await expect(autocompletePopover(page).getByText("/review", { exact: true })).toBeVisible({
        timeout: 30_000,
      });
      const offsetBefore = await menuOffsetFromComposer(page);
      const composerBefore = await composerLeft(page);
      expect(offsetBefore).toBeGreaterThan(20);

      await ensureWorkspaceAgentPaneVisible(page);

      // Explorer gives its width back to the agent pane, so the centred composer moves right.
      await expect
        .poll(() => composerLeft(page), { timeout: 10_000 })
        .toBeGreaterThan(composerBefore! + 4);
      // Give the Explorer animation time to settle. A precision of -1 allows under 5 px of drift.
      await expect
        .poll(() => menuOffsetFromComposer(page), { timeout: 5_000 })
        .toBeCloseTo(offsetBefore!, -1);
      await expectMenuAtSlash(page, "/review");
    } finally {
      await agent.cleanup();
    }
  });

  test("follows its trigger to the next line when the search wraps at the composer's full height", async ({
    page,
  }) => {
    const command = "reviewtheentirepullrequestcarefully";
    await installListCommandsStub(page, () => ({
      commands: [
        ...TEST_COMMANDS,
        { name: command, description: "Review it all", argumentHint: "", kind: "skill" },
      ],
      error: null,
    }));
    const agent = await openReadyMockAgent(page);

    try {
      const input = composerLocator(page);
      await expect(input).toBeEditable({ timeout: 30_000 });
      // Enough lines that the composer stops growing and scrolls, so typing never resizes it.
      const lines = Array.from({ length: 40 }, (_, index) => `line ${index}`).join("\n");
      const slashBefore = await placeSlashNearLineEnd(page, lines);

      await page.keyboard.type(command.slice(1), { delay: 20 });

      await expect
        .poll(() => lastSlashLeft(page), { timeout: 10_000 })
        .toBeLessThan(slashBefore - 100);
      await expectMenuAtSlash(page, `/${command}`);
    } finally {
      await agent.cleanup();
    }
  });

  test("forgets an arrow-key choice once the search changes", async ({ page }) => {
    await installListCommandsStub(page);
    const session = await seedMockAgentWorkspace({
      repoPrefix: "autocomplete-stale-choice-",
      title: "Autocomplete stale choice",
    });

    try {
      await openAgentRoute(page, session);
      await expectWorkspaceTabVisible(page, session.agentId);
      const input = composerLocator(page);
      await expect(input).toBeEditable({ timeout: 30_000 });
      await input.fill("/");
      const popover = page.getByTestId("composer-autocomplete-popover");
      await expect(popover.getByText("/tdd", { exact: true }).first()).toBeVisible({
        timeout: 30_000,
      });

      // Down wraps from the default bottom row to the top: /clear, then /exit.
      await input.press("ArrowDown");
      await input.press("ArrowDown");
      await input.press("h");
      // On web the search reads the cursor after paint, so the input's value runs ahead of
      // the list. Wait on the list itself. The list mounts only the rows near its scroll
      // position, so one missing row proves nothing: right after the arrows wrap to the top,
      // /tdd at the bottom is unmounted while the search is still "". With the search at "",
      // the list always mounts the bottom row (/tdd) or the chosen one (/exit); only the
      // search "h" leaves both out. Check them in one query so no frame falls between them.
      await expect(
        popover.filter({
          has: page.getByText("/help", { exact: true }),
          hasNot: page.getByText(/^\/(tdd|exit)$/),
        }),
      ).toBeVisible();
      await input.press("Backspace");
      await expectComposerText(page, "/");
      // /tdd is back only once the search is "" again.
      await expect(popover.getByText("/tdd", { exact: true }).first()).toBeVisible();
      await input.press("Enter");

      await expectComposerText(page, "/tdd ");
      await expectWorkspaceTabVisible(page, session.agentId);
    } finally {
      await session.cleanup();
    }
  });

  test("shows loading inside the popover until a slow host answers", async ({ page }) => {
    const host = createHeldReply();
    await installListCommandsStub(page, host.reply);
    const agent = await openReadyMockAgent(page);

    try {
      const input = composerLocator(page);
      await expect(input).toBeEditable({ timeout: 30_000 });
      await input.fill("/");

      const popover = page.getByTestId("composer-autocomplete-popover");
      await expect(popover.getByTestId("composer-autocomplete-loading")).toBeVisible({
        timeout: 30_000,
      });
      const loading = await visiblePopoverBox(page);

      host.release();
      await expect(popover.getByText("/help", { exact: true }).first()).toBeVisible({
        timeout: 30_000,
      });
      await expect(popover.getByTestId("composer-autocomplete-loading")).toHaveCount(0);
      const results = await visiblePopoverBox(page);

      expect(Math.abs(results.bottom - loading.bottom)).toBeLessThanOrEqual(4);
    } finally {
      await agent.cleanup();
    }
  });

  test("shows why commands failed, keeps Enter from choosing a hidden command, and retries", async ({
    page,
  }) => {
    let reply: () => ListCommandsReply | Promise<ListCommandsReply> = () => ({
      commands: [],
      error: "Timed out waiting for the agent session",
    });
    await installListCommandsStub(page, () => reply());
    const session = await seedMockAgentWorkspace({
      repoPrefix: "autocomplete-failing-host-",
      title: "Autocomplete failing host",
    });

    try {
      await openAgentRoute(page, session);
      await expectWorkspaceTabVisible(page, session.agentId);
      const input = composerLocator(page);
      await expect(input).toBeEditable({ timeout: 30_000 });
      await input.fill("/");

      const popover = page.getByTestId("composer-autocomplete-popover");
      const errorRow = popover.getByTestId("composer-autocomplete-error");
      await expect(errorRow).toContainText("Timed out waiting for the agent session", {
        timeout: 30_000,
      });

      await input.press("Enter");
      await page.waitForTimeout(500);
      await expectWorkspaceTabVisible(page, session.agentId);

      await input.fill("/");
      await expect(errorRow).toBeVisible({ timeout: 30_000 });

      const host = createHeldReply();
      reply = host.reply;
      await errorRow.getByRole("button", { name: "Retry" }).click();
      await expect(popover.getByTestId("composer-autocomplete-loading")).toBeVisible();

      host.release();
      await expect(popover.getByText("/help", { exact: true }).first()).toBeVisible({
        timeout: 30_000,
      });
    } finally {
      await session.cleanup();
    }
  });

  test.describe("compact sidebar layering", () => {
    test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

    test("keeps the mobile agent sidebar above autocomplete", async ({ page }) => {
      await installListCommandsStub(page);
      const agent = await openReadyMockAgent(page, { expectWorkspaceTab: false });

      try {
        const input = composerLocator(page);
        await expect(input).toBeEditable({ timeout: 30_000 });

        await input.fill("/");
        const popover = page.getByTestId("composer-autocomplete-popover");
        await expect(popover.getByText("/help", { exact: true }).first()).toBeVisible({
          timeout: 30_000,
        });

        // The sidebar covers the composer, so the composer gives up its popover while the
        // sidebar is open and brings it back once the sidebar closes.
        await openMobileAgentSidebar(page);
        await expectMobileAgentSidebarVisible(page);
        await expect(page.getByTestId("sidebar-close")).toHaveCount(0);
        await expect(popover).toHaveCount(0);

        await swipeTouchHorizontal(page, { startX: 280, endX: 20 });
        await expectMobileAgentSidebarHidden(page);
        await expect(popover.getByText("/help", { exact: true }).first()).toBeVisible();
      } finally {
        await agent.cleanup();
      }
    });
  });
});
