import { readFile } from "node:fs/promises";
import { observeFileUploads } from "../support/helpers/file-uploads";
import type { Locator } from "@playwright/test";
import { textDragBounds } from "../support/helpers/text-selection";
import { expect, isolatedHostTest, test, type Page } from "../support/fixtures";
import {
  awaitAssistantMessage,
  expectAgentIdle,
  expectInlineWorkingIndicator,
  expectVisibleAgentSurfacesIdle,
} from "../support/helpers/agent-stream";
import {
  expectNearBottom,
  readScrollMetrics,
  scrollAgentChatToBottom,
  waitForScrollableChat,
} from "../support/helpers/agent-bottom-anchor";
import { gotoAppShell, selectModel } from "../support/helpers/app";
import {
  createMockIdleAgent,
  expectWorkspaceTabVisible,
  openWorkspaceWithAgents,
} from "../support/helpers/archive-tab";
import {
  activateRetainedComposerTab,
  attachComposerTestImage,
  attachFileFromMenu,
  attachImageFromMenu,
  blurComposerInput,
  closeImageLightbox,
  composerLocator,
  configureComposerQueueSend,
  controlFileUploadCompletion,
  copyLatestTurnIntoComposer,
  dropFileOnComposer,
  enterComposerFullscreen,
  exitComposerFullscreen,
  expectAttachButtonDisabled,
  expectAttachmentPill,
  expectComposerDisabled,
  expectComposerDraftSelection,
  expectComposerEditable,
  expectComposerFocused,
  expectComposerFullscreenControls,
  expectComposerFullscreenFitsVisibleViewport,
  expectComposerNotFocused,
  expectComposerText,
  expectComposerVisible,
  expectGithubAttachmentPill,
  expectQueuedMessageButton,
  expectWorkspaceHeaderHidden,
  expectWorkspaceHeaderVisible,
  failImageSaves,
  fillComposerDraft,
  moveComposerCaretAndPressBeforeRender,
  openAttachmentMenu,
  openGithubPickerFromMenu,
  openGithubWorkspace,
  openImageChooserFromMenu,
  openImageLightbox,
  pasteClipboardIntoComposer,
  pasteComposerTestImage,
  pasteFilesIntoComposer,
  pressInterruptShortcut,
  queueComposerWithButton,
  readComposerSelection,
  removeAttachmentPill,
  resizeComposerViewport,
  roundTripComposerTabBeforePaint,
  selectComposerDraftRange,
  selectGithubOption,
  sendComposerWithButton,
  composerError,
  dismissComposerError,
  sendDraftToQueue,
  startRunningMockAgent,
  submitMessage,
  submitMessageWithButton,
  switchComposerTabWithKeyboard,
  typeInComposerAndClickBeforeRender,
  typeIntoFocusedComposer,
  undoComposerEdit,
  redoComposerEdit,
  type ComposerSelection,
} from "../support/helpers/composer";
import { editQueuedMessage } from "../support/helpers/composer-queue";
import {
  installDaemonWebSocketGate,
  type DaemonWebSocketGate,
  type ClientRequest,
} from "../support/helpers/daemon-websocket-gate";
import {
  chatFindQuery,
  chatFindStatus,
  expectChatFindHighlight,
  openChatFind,
} from "../support/helpers/chat-find";
import { openFileExplorer } from "../support/helpers/file-explorer";
import {
  createTempGithubRepo,
  resolveGithubDaemonAuthEnv,
} from "../support/helpers/github-fixtures";
import { clickNewChat } from "../support/helpers/launcher";
import {
  openAgentRoute,
  seedMockAgentWorkspace,
  type MockAgentWorkspace,
} from "../support/helpers/mock-agent";
import {
  delayBrowserAgentCreatedStatus,
  expectNewWorkspaceProjectSelected,
  openGlobalNewWorkspaceComposer,
  openNewWorkspaceComposer,
  openStartingRefPicker,
  selectBranchInPicker,
  selectWorkspaceIsolation,
} from "../support/helpers/new-workspace";
import { seedWorkspace } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import { swipeTouchHorizontal } from "../support/helpers/settings";
import {
  closeMobileAgentSidebar,
  closeMobileExplorer,
  expectMobileAgentSidebarHidden,
  expectMobileAgentSidebarVisible,
  expectMobileExplorerHidden,
  expectMobileExplorerVisible,
  openMobileAgentSidebar,
  openMobileAgentSidebarWithKeyboard,
  swipeOpenMobileExplorer,
} from "../support/helpers/sidebar";
import {
  expectTimelinePromptPositionPreserved,
  rememberTimelinePromptPosition,
  seedLongMockAgentTimeline,
  waitForTimelineGeometryToSettle,
} from "../support/helpers/timeline-pagination";
import {
  refuseNextReload,
  reloadAgentFromTabMenu,
  ensureExplorerSidebar,
  ensureWorkspaceAgentPaneVisible,
} from "../support/helpers/workspace-tabs";
import {
  expectWorkspaceDeckEntryCount,
  switchWorkspaceViaSidebar,
  waitForSidebarHydration,
  workspaceDeckEntryLocator,
} from "../support/helpers/workspace-ui";
import { rewindConversationAt } from "../support/helpers/rewind-flow";

const MINIMAL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const TEST_IMAGE = { name: "test.png", mimeType: "image/png", buffer: MINIMAL_PNG };
const TEST_JSON = {
  name: "config.json",
  mimeType: "application/json",
  buffer: Buffer.from(JSON.stringify({ composer: "drop" })),
};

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
    name: "handoff",
    description: "Prepare a complete handoff note for another agent",
    argumentHint: "[agent]",
  },
  {
    name: "review",
    description: "Review the current change",
    argumentHint: "",
    kind: "skill",
  },
] as const;

interface ListCommandsReply {
  commands: readonly { name: string; description: string; argumentHint: string; kind?: string }[];
  error: string | null;
}

const TEST_COMMANDS_REPLY: ListCommandsReply = { commands: TEST_COMMANDS, error: null };

function installCommandsTransformer(
  gate: DaemonWebSocketGate,
  getReply: () => ListCommandsReply = () => TEST_COMMANDS_REPLY,
): void {
  gate.setServerMessageTransformer((message) => {
    if (message.type !== "list_commands_response" || !message.payload) return false;
    const payload = message.payload as { commands?: unknown; error?: string | null };
    const next = getReply();
    payload.commands = next.commands;
    payload.error = next.error;
    return true;
  });
}

function getAgentCommandRequests(gate: DaemonWebSocketGate) {
  return gate
    .getClientRequests("list_commands_request")
    .filter((request) => !("draftConfig" in request));
}

function autocompletePopover(page: Page) {
  return page.getByTestId("composer-autocomplete-popover").filter({ visible: true });
}

function composerPill(page: Page, label: string) {
  return composerLocator(page).getByTestId("prompt-token-pill").filter({ hasText: label });
}

async function pickSuggestion(page: Page, typed: string, name: string): Promise<void> {
  await page.keyboard.type(typed, { delay: 40 });
  const suggestion = autocompletePopover(page).getByText(name, { exact: true }).first();
  await expect(suggestion).toBeVisible({ timeout: 30_000 });
  await suggestion.click();
}

const RELEASE_NOTES = "docs/release notes.md";

function sentPills(message: Locator) {
  return message.getByTestId("prompt-token-pill");
}

function holdSends(request: ClientRequest): "hold" | null {
  return request.type === "send_agent_message_request" ? "hold" : null;
}

/** The sent prompt draws these pills, and the file pill still names its whole path. */
async function expectSentPills(message: Locator, labels: string[]): Promise<void> {
  await expect(sentPills(message)).toHaveText(labels);
  await expect(message.getByRole("img", { name: RELEASE_NOTES })).toHaveAttribute(
    "title",
    RELEASE_NOTES,
  );
}

/** Drags from the first character of a sent prompt to its last, then copies the selection. */
async function copyByDragging(page: Page, message: Locator): Promise<string> {
  const box = (await message.locator('[data-message-text="true"]').boundingBox())!;
  await page.mouse.move(box.x, box.y + 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width, box.y + box.height - 2, { steps: 8 });
  await page.mouse.up();
  await page.keyboard.press("ControlOrMeta+c");
  return page.evaluate(() => navigator.clipboard.readText());
}

async function copyWithButton(page: Page, message: Locator): Promise<string> {
  await page.evaluate(() => navigator.clipboard.writeText(""));
  await sentPills(message).first().hover();
  await message.getByRole("button", { name: "Copy message", exact: true }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).not.toBe("");
  return page.evaluate(() => navigator.clipboard.readText());
}

/**
 * The pills of the first sent prompt in every frame that shows it, one entry per change. Start it
 * before sending. Calling the result stops it.
 */
async function recordSentPillFrames(page: Page): Promise<() => Promise<string[]>> {
  const recorder = await page.evaluateHandle(() => {
    const seen: string[] = [];
    let frame = 0;
    const sample = () => {
      const message = document.querySelector('[data-testid="user-message"]');
      if (message) {
        const pills = message.querySelectorAll('[data-testid="prompt-token-pill"]');
        const painted = Array.from(pills, (pill) => pill.textContent).join(" | ");
        if (seen.at(-1) !== painted) seen.push(painted);
      }
      frame = requestAnimationFrame(sample);
    };
    sample();
    return {
      stop: () => {
        cancelAnimationFrame(frame);
        return seen;
      },
    };
  });
  return () => recorder.evaluate((handle) => handle.stop());
}
async function selectReadmeMention(page: Page): Promise<void> {
  await fillComposerDraft(page, "@README");
  await expect(autocompletePopover(page).getByText("README.md", { exact: true })).toBeVisible();
  await expect(autocompletePopover(page).getByText("example.org", { exact: true })).toHaveCount(0);
  await composerLocator(page).press("Enter");
  await expectComposerText(page, '@"README.md" ');
}

async function expectSentUserMessage(
  page: Page,
  text: string,
  expectedCount: number,
  method: "enter" | "button" = "enter",
) {
  if (method === "button") {
    await submitMessageWithButton(page, text);
  } else {
    await submitMessage(page, text);
  }
  await expect(page.getByTestId("user-message")).toHaveCount(expectedCount, { timeout: 30_000 });
  await expectComposerText(page, "");
}

async function writeCompactDraft(page: Page, text: string): Promise<void> {
  await composerLocator(page).fill(text);
  await expectComposerText(page, text);
}

/** Freeze the page's timers and animation frames until `page.clock.resume()`. */
async function pausePageClock(page: Page): Promise<void> {
  const now = Date.now();
  await page.clock.install({ time: now });
  await page.clock.pauseAt(now + 60_000);
}

async function reservedBandPoints(
  page: Page,
  bandX: number,
  topY: number,
): Promise<Array<{ x: number; y: number }>> {
  const editor = (await composerLocator(page).boundingBox())!;
  return [
    { x: bandX, y: topY },
    { x: bandX, y: editor.y + editor.height - 6 },
  ];
}

async function shrinkVisibleViewport(page: Page): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setPageScaleFactor", { pageScaleFactor: 2 });
  await expect.poll(() => page.evaluate(() => window.visualViewport!.height)).toBe(422);
  await cdp.detach();
}

async function panVisibleViewport(page: Page): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x: 4, y: 300 }],
  });
  for (let y = 290; y >= 100; y -= 10) {
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: 4, y }],
    });
  }
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await expect.poll(() => page.evaluate(() => window.visualViewport!.offsetTop)).toBeGreaterThan(0);
  await cdp.detach();
}

const PLACEMENT_TOLERANCE = 4;

async function menuDeviationFromComposer(page: Page): Promise<number> {
  const composer = await page.getByTestId("message-input-root").boundingBox();
  const menu = await autocompletePopover(page).boundingBox();
  if (!composer || !menu) return Infinity;
  return Math.max(Math.abs(menu.x - composer.x), Math.abs(menu.width - composer.width));
}

async function menuDeviationAfterComposerMoves(page: Page, leftBefore: number): Promise<number> {
  const composer = await page.getByTestId("message-input-root").boundingBox();
  if (!composer || composer.x <= leftBefore + PLACEMENT_TOLERANCE) return Infinity;
  return menuDeviationFromComposer(page);
}

async function expectSingleCurrentWorkspaceDeckEntry(
  page: Page,
  input: { expectedDeckEntryCount: number; serverId: string; workspaceId: string },
): Promise<void> {
  await expectWorkspaceDeckEntryCount(page, input.expectedDeckEntryCount);
  const currentEntries = workspaceDeckEntryLocator(page, input.serverId, input.workspaceId);
  await expect(currentEntries).toHaveCount(1);
  await expect(currentEntries.filter({ visible: true })).toHaveCount(1);
}

function isCursorBeforeTail(selection: ComposerSelection | null): boolean {
  return selection !== null && selection.start === selection.end && selection.start < 23;
}

async function expectMenuAnchoredToComposer(page: Page): Promise<void> {
  await expect.poll(() => menuDeviationFromComposer(page)).toBeLessThanOrEqual(PLACEMENT_TOLERANCE);
}

async function expectMenuFollowsComposerMove(page: Page, leftBefore: number): Promise<void> {
  await expect
    .poll(() => menuDeviationAfterComposerMoves(page, leftBefore), { timeout: 15_000 })
    .toBeLessThanOrEqual(PLACEMENT_TOLERANCE);
}

async function expectHoverMediaUnsupported(page: Page): Promise<void> {
  expect(
    await page.evaluate(() => window.matchMedia("(hover: hover) and (pointer: fine)").matches),
  ).toBe(false);
}

async function expectCursorBeforeTail(page: Page): Promise<void> {
  await expect.poll(async () => isCursorBeforeTail(await readComposerSelection(page))).toBe(true);
}

const COMPACT_PANELS = [
  {
    name: "agent list",
    open: openMobileAgentSidebarWithKeyboard,
    expectOpen: expectMobileAgentSidebarVisible,
    close: closeMobileAgentSidebar,
    expectClosed: expectMobileAgentSidebarHidden,
  },
  {
    name: "Explorer",
    open: swipeOpenMobileExplorer,
    expectOpen: expectMobileExplorerVisible,
    close: closeMobileExplorer,
    expectClosed: expectMobileExplorerHidden,
  },
] as const;

test.describe("Composer focus, paging, and paste", () => {
  test("focuses chat feed for keyboard paging without losing scroll position or composer draft", async ({
    page,
  }) => {
    const agent = await seedLongMockAgentTimeline({ turns: 8 });
    try {
      await openAgentRoute(page, agent);
      const composer = composerLocator(page);
      const feed = page.getByTestId("agent-chat-scroll").filter({ visible: true });
      await composer.fill("Keep this draft");
      await feed.getByText(agent.newestPrompt, { exact: true }).click();
      await expect(feed).toBeFocused();

      const beforePaging = await readScrollMetrics(page);
      expect(beforePaging.offsetY).toBeGreaterThan(beforePaging.viewportHeight);
      await page.keyboard.press("PageUp");
      await expect
        .poll(async () => (await readScrollMetrics(page)).offsetY)
        .toBeLessThan(beforePaging.offsetY - beforePaging.viewportHeight / 2);
      await page.keyboard.press("PageDown");
      await expect
        .poll(async () => (await readScrollMetrics(page)).distanceFromBottom)
        .toBeLessThanOrEqual(2);

      await composer.click();
      await expectComposerFocused(page);
      await feed.click({ position: { x: 2, y: 40 } });
      await expect(feed).toBeFocused();
      await page.keyboard.press("PageUp");
      await expect
        .poll(async () => (await readScrollMetrics(page)).distanceFromBottom)
        .toBeGreaterThan(beforePaging.viewportHeight / 2);
      await waitForTimelineGeometryToSettle(page);
      const readingPrompt = agent.prompts[4];
      await expect(feed.getByText(readingPrompt, { exact: true })).toBeInViewport();
      const readingPosition = await rememberTimelinePromptPosition(page, readingPrompt);
      await agent.client.sendAgentMessage(agent.agentId, "emit 2 coalesced agent stream updates");
      await agent.client.waitForFinish(agent.agentId, 15_000);
      await expect(feed.getByText(/stress-update-1/)).toHaveCount(1);
      await waitForTimelineGeometryToSettle(page);
      await expectTimelinePromptPositionPreserved(page, readingPosition);
      await expectComposerText(page, "Keep this draft");
    } finally {
      await agent.cleanup();
    }
  });

  test("selecting a spoken reply stays out of the composer", async ({ page }) => {
    const sentence = "Please review the changes.";
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "spoken-selection-",
      title: "Spoken selection",
      initialPrompt: "Speak a short reply.",
      featureValues: { mockAssistantResponse: sentence },
    });
    try {
      await agent.client.waitForFinish(agent.agentId, 15_000);
      await openAgentRoute(page, agent);
      await composerLocator(page).fill("Keep this draft");

      await expect(page.getByText("Spoke", { exact: true })).toBeVisible();
      const reply = page.getByText(sentence, { exact: true });
      await reply.hover();
      const word = await textDragBounds(reply, "review");
      await page.mouse.move(word.left, word.y);
      await page.mouse.down();
      await page.mouse.move(word.right, word.y, { steps: 10 });
      await page.mouse.up();
      expect(await page.evaluate(() => window.getSelection()?.toString())).toBe("review");

      await reply.click({ clickCount: 3 });
      expect(await page.evaluate(() => window.getSelection()?.toString().trim())).toBe(sentence);
      await expectComposerText(page, "Keep this draft");
    } finally {
      await agent.cleanup();
    }
  });

  test("focusing the feed preserves assistant text selection and code copy controls", async ({
    page,
    context,
  }) => {
    const sentence = "Select this assistant sentence.";
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "chat-focus-selection-",
      title: "Chat focus selection",
      initialPrompt: "Render text and code.",
      featureValues: {
        mockAssistantResponse: `${sentence}\n\n\`\`\`bash\necho example\n\`\`\``,
      },
    });
    try {
      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
      await agent.client.waitForFinish(agent.agentId, 15_000);
      await openAgentRoute(page, agent);
      await composerLocator(page).fill("Keep this draft");

      const feed = page.getByTestId("agent-chat-scroll").filter({ visible: true });
      await feed.getByText(sentence, { exact: true }).click({ clickCount: 3 });
      await expect(feed).toBeFocused();
      expect(await page.evaluate(() => window.getSelection()?.toString().trim())).toBe(sentence);
      await page.keyboard.press("ControlOrMeta+c");
      expect((await page.evaluate(() => navigator.clipboard.readText())).trim()).toBe(sentence);

      const code = feed.locator('[data-paseo-markdown-language="bash"]');
      await code.hover();
      await code.locator("[data-paseo-markdown-ignore]").click();
      await expect(feed).not.toBeFocused();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("echo example");
      await expectComposerText(page, "Keep this draft");
    } finally {
      await agent.cleanup();
    }
  });

  test("focuses composer on open and keeps focus across submit, rich paste, and offline paste", async ({
    page,
  }) => {
    const copiedTable =
      "| Resource | Status |\n| --- | --- |\n| [Unicode](https://example.com/日本語) | ~~closed~~ |\n| [Space](<https://example.com/a b>) | **open** |\n| [ASCII](https://example.com/1) | closed |";
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "composer-focus-",
      title: "Composer focus",
      featureValues: { mockAssistantResponse: copiedTable },
    });
    const connection = await installDaemonWebSocketGate(page);
    try {
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);
      await expectComposerFocused(page);

      await test.step("pointer and keyboard submit leave composer ready and focused", async () => {
        await submitMessageWithButton(page, "Pointer submission");
        await expectComposerText(page, "");
        await expectComposerFocused(page);
        await typeIntoFocusedComposer(page, "Ready after Send");
        await expectComposerText(page, "Ready after Send");
        await agent.client.waitForFinish(agent.agentId, 15_000);
        await expectComposerFocused(page);

        await submitMessage(page, "First message");
        await expectComposerFocused(page);
      });

      await test.step("rich HTML link paste supports undo/redo and works while disconnected", async () => {
        await typeIntoFocusedComposer(page, "Investigate: replace this. Thanks");
        await selectComposerDraftRange(page, 13, 25);
        await pasteClipboardIntoComposer({
          page,
          html: '<a href="https://example.com/issues/39150">this FR</a>',
          text: "this FR",
        });
        await expectComposerText(
          page,
          "Investigate: [this FR](https://example.com/issues/39150). Thanks",
        );
        await undoComposerEdit(page);
        await expectComposerText(page, "Investigate: replace this. Thanks");
        await redoComposerEdit(page);
        await expectComposerText(
          page,
          "Investigate: [this FR](https://example.com/issues/39150). Thanks",
        );
        await typeIntoFocusedComposer(page, " next");
        await expectComposerText(
          page,
          "Investigate: [this FR](https://example.com/issues/39150) next. Thanks",
        );
        await agent.client.waitForFinish(agent.agentId, 15_000);
        await expect(
          page.getByRole("button", { name: "Copy turn", exact: true }).last(),
        ).toBeVisible();

        await connection.drop();
        await connection.waitForBlockedConnection();
        await pasteClipboardIntoComposer({
          page,
          html: '<a href="https://example.com/offline">offline link</a>',
          text: "offline link",
        });
        await expectComposerText(
          page,
          "Investigate: [this FR](https://example.com/issues/39150) next[offline link](https://example.com/offline). Thanks",
        );
      });

      await test.step("HTML table paste and Copy turn paste produce expected Markdown", async () => {
        await fillComposerDraft(page, "");
        await pasteClipboardIntoComposer({
          page,
          html: '<table><thead><tr><th>Resource</th><th>Status</th></tr></thead><tbody><tr><td><a href="https://example.com/issue">Issue</a></td><td>closed</td></tr></tbody></table>',
          text: "Resource\tStatus\nIssue\tclosed",
        });
        await expectComposerText(
          page,
          "| Resource | Status |\n| --- | --- |\n| [Issue](https://example.com/issue) | closed |",
        );
        await fillComposerDraft(page, "");
        await pasteClipboardIntoComposer({
          page,
          html: '<a href="https://example.com/">Issue</a><table></table>',
          text: "Issue",
        });
        await expectComposerText(page, "[Issue](https://example.com/)");
        await copyLatestTurnIntoComposer(page);
        await expectComposerText(page, copiedTable);
        await expectComposerFocused(page);
      });
    } finally {
      await agent.cleanup();
    }
  });
});

test.describe("touch focus policy", () => {
  test.use({ viewport: { width: 1024, height: 768 }, isMobile: true, hasTouch: true });

  test("leaves the composer unfocused on open, remount, and retained tab switch on touch", async ({
    page,
  }) => {
    const workspace = await seedWorkspace({ repoPrefix: "composer-touch-focus-" });
    try {
      const first = await createMockIdleAgent(workspace.client, {
        cwd: workspace.repoPath,
        workspaceId: workspace.workspaceId,
        title: "First touch chat",
      });
      const second = await createMockIdleAgent(workspace.client, {
        cwd: workspace.repoPath,
        workspaceId: workspace.workspaceId,
        title: "Second touch chat",
      });
      await openWorkspaceWithAgents(page, [first, second]);
      await expectComposerVisible(page);
      await expect(composerLocator(page)).toBeEditable();

      await test.step("opening and submitting leave the composer unfocused on touch", async () => {
        await expectHoverMediaUnsupported(page);
        await expectComposerNotFocused(page);
        await submitMessageWithButton(page, "Touch submission");
        await expectComposerText(page, "");
        await expectComposerNotFocused(page);
      });

      await test.step("remounting after Settings navigation keeps draft but does not restore focus", async () => {
        await composerLocator(page).fill("Keep this draft through remount");
        await expectComposerFocused(page);
        await page.keyboard.press("ControlOrMeta+Comma");
        await expect(page).toHaveURL(/\/settings/, { timeout: 15_000 });
        await page.goBack();
        await expectComposerVisible(page);
        await expectComposerText(page, "Keep this draft through remount");
        await expectComposerNotFocused(page);
        await composerLocator(page).tap();
        await expectComposerFocused(page);
      });

      await test.step("returning to an inactive retained tab does not restore focus on touch", async () => {
        for (const draft of ["Keep this touch draft", "Edit this touch draft again"]) {
          await composerLocator(page).fill(draft);
          await expectComposerFocused(page);
          await roundTripComposerTabBeforePaint(page, "Second touch chat");
          await expectComposerText(page, draft);
          await expectComposerNotFocused(page);
          await composerLocator(page).tap();
          await expectComposerFocused(page);
          await typeIntoFocusedComposer(page, " after return");
          await expectComposerText(page, `${draft} after return`);
        }
      });
    } finally {
      await workspace.cleanup();
    }
  });
});

test("closing compact panels keeps the composer unfocused and preserves its draft", async ({
  page,
}) => {
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "composer-focus-panel-",
    title: "Composer focus under compact panels",
  });
  const draft = "Line one\nLine two\nLine three";
  try {
    await resizeComposerViewport(page, "portrait");
    await openAgentRoute(page, agent);
    await expectComposerVisible(page);

    for (const panel of COMPACT_PANELS) {
      await test.step(`closing the ${panel.name} leaves an untouched editor unfocused`, async () => {
        await expectComposerNotFocused(page);
        await panel.open(page);
        await panel.expectOpen(page);
        await panel.close(page);
        await panel.expectClosed(page);
        await expectComposerNotFocused(page);
      });
    }

    for (const panel of COMPACT_PANELS) {
      await test.step(`closing the ${panel.name} leaves a blurred inline editor unfocused`, async () => {
        await composerLocator(page).fill(draft);
        await composerLocator(page).click();
        await expectComposerFocused(page);
        await panel.open(page);
        await panel.expectOpen(page);
        await blurComposerInput(page);
        await panel.close(page);
        await panel.expectClosed(page);
        await expectComposerNotFocused(page);
        await expectComposerText(page, draft);
      });
    }

    for (const panel of COMPACT_PANELS) {
      await test.step(`closing the ${panel.name} leaves a blurred fullscreen editor unfocused`, async () => {
        await composerLocator(page).click();
        await enterComposerFullscreen(page);
        await expectComposerFullscreenControls(page);
        await expectComposerFocused(page);
        await panel.open(page);
        await panel.expectOpen(page);
        await blurComposerInput(page);
        await panel.close(page);
        await panel.expectClosed(page);
        await expectComposerNotFocused(page);
        await expectComposerFullscreenControls(page);
        await expectComposerText(page, draft);
        await exitComposerFullscreen(page);
        await expectWorkspaceHeaderVisible(page);
      });
    }
  } finally {
    await agent.cleanup();
  }
});

test.describe("Composer whitespace, fullscreen, and viewport", () => {
  test("preserves blank lines across edits, wrapping, and bottom-pinned chat growth", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "composer-whitespace-",
      title: "Composer whitespace",
      model: "ten-second-stream",
    });
    try {
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);
      const composer = composerLocator(page);
      const blankLines = "\n\n\n\n\n";

      await test.step("blank lines survive deleting trailing text", async () => {
        await composer.fill(`${blankLines}x`);
        await expectComposerText(page, `${blankLines}x`);
        await composer.press("Backspace");
        await expectComposerText(page, blankLines);
      });

      await test.step("Shift+Enter inserts a newline and keeps subsequent glyphs", async () => {
        await composer.fill("alpha\nbeta");
        await composer.press("Shift+Enter");
        await composer.pressSequentially("x");
        await expectComposerText(page, "alpha\nbeta\nx");
      });

      await test.step("narrowing the viewport preserves a wrapped draft", async () => {
        await page.setViewportSize({ width: 1280, height: 1200 });
        await composer.fill("");
        const text = "A sentence that wraps when the editor becomes narrower. ".repeat(8);
        await composer.fill(text);
        await expectComposerText(page, text);
        await page.setViewportSize({ width: 480, height: 1200 });
        await expectComposerText(page, text);
        await page.setViewportSize({ width: 1280, height: 800 });
      });

      await test.step("composer growth keeps a bottom-pinned chat at the bottom", async () => {
        await submitMessage(page, "Produce enough content to make the chat scrollable.");
        await awaitAssistantMessage(page);
        await waitForScrollableChat(page, { minScrollableDistance: 200, timeout: 30_000 });
        await scrollAgentChatToBottom(page);

        await composer.fill("alpha");
        for (let line = 0; line < 8; line += 1) {
          await composer.press("Shift+Enter");
        }
        await expectNearBottom(page);
      });
    } finally {
      await agent.cleanup();
    }
  });

  test("compact composer caps growth, focuses from reserved band, preserves fullscreen edits and images, and follows visual viewport", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "composer-compact-fullscreen-",
      title: "Compact fullscreen composer",
    });
    try {
      await resizeComposerViewport(page, "portrait");
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);
      const exitButton = page.getByRole("button", { name: "Exit fullscreen", exact: true });
      const fullscreenButton = page.getByRole("button", { name: "Fullscreen", exact: true });

      await test.step("long compact drafts keep header, fullscreen button, and send button in view", async () => {
        await writeCompactDraft(page, "A long draft line\n".repeat(40));
        await expectWorkspaceHeaderVisible(page);
        await expect(fullscreenButton).toBeInViewport();
        await expect(
          page.getByRole("button", { name: "Send message", exact: true }),
        ).toBeInViewport();
      });

      await test.step("the reserved band beside the inline editor focuses it with and without Fullscreen", async () => {
        const longDraft = "Band first line\nBand second line\nBand third line";
        await writeCompactDraft(page, longDraft);
        await expect(fullscreenButton).toBeVisible();
        const buttonBox = (await fullscreenButton.boundingBox())!;
        const bandX = buttonBox.x + buttonBox.width / 2;

        for (const point of await reservedBandPoints(
          page,
          bandX,
          buttonBox.y + buttonBox.height + 10,
        )) {
          await blurComposerInput(page);
          await page.mouse.click(point.x, point.y);
          await expectComposerFocused(page);
          await expectComposerText(page, longDraft);
          await expect(exitButton).toHaveCount(0);
        }

        await writeCompactDraft(page, "Short");
        await expect(fullscreenButton).toHaveCount(0);
        const editorBox = (await composerLocator(page).boundingBox())!;
        for (const point of await reservedBandPoints(page, bandX, editorBox.y + 6)) {
          await blurComposerInput(page);
          await page.mouse.click(point.x, point.y);
          await expectComposerFocused(page);
          await expectComposerText(page, "Short");
          await expect(exitButton).toHaveCount(0);
        }
      });

      await test.step("fullscreen affordance threshold and draft, selection, and attachment round trip", async () => {
        await attachComposerTestImage(page);
        await expectAttachmentPill(page, "composer-image-attachment-pill");
        await writeCompactDraft(page, "First line\nSecond line");
        await expect(fullscreenButton).toHaveCount(0);
        await writeCompactDraft(page, "First line\nSecond line\nThird line");
        await expect(fullscreenButton).toBeVisible();
        await writeCompactDraft(
          page,
          "A sentence with enough words to wrap across several rendered lines in a narrow input. ".repeat(
            4,
          ),
        );
        await expect(fullscreenButton).toBeVisible();

        await selectComposerDraftRange(page, 4, 17);
        await enterComposerFullscreen(page);
        await expectComposerFullscreenControls(page);
        await expectWorkspaceHeaderHidden(page);
        await expectComposerDraftSelection(page, 4, 17);
        await expect(page.getByTestId("composer-image-attachment-pill")).toHaveCount(0);
        await writeCompactDraft(page, "Edited fullscreen draft\nSecond line\nThird line");
        await selectComposerDraftRange(page, 3, 12);

        await exitComposerFullscreen(page);
        await expectWorkspaceHeaderVisible(page);
        await expectComposerText(page, "Edited fullscreen draft\nSecond line\nThird line");
        await expectComposerDraftSelection(page, 3, 12);
        await expectAttachmentPill(page, "composer-image-attachment-pill");
        await expectComposerFocused(page);

        await sendComposerWithButton(page);
        await expectComposerText(page, "");
        await expect(page.getByTestId("composer-image-attachment-pill")).toHaveCount(0);
        await writeCompactDraft(page, "Typed after the fullscreen cycle");
        await sendComposerWithButton(page);
        await expectComposerText(page, "");
      });

      await test.step("pasted images stay attached across fullscreen entry and exit", async () => {
        await writeCompactDraft(page, "First line\nSecond line\nThird line");
        expect(await pasteComposerTestImage(page)).toBe(true);
        await expect(page.getByTestId("composer-image-attachment-pill")).toHaveCount(1);
        await enterComposerFullscreen(page);
        expect(await pasteComposerTestImage(page)).toBe(true);
        await exitComposerFullscreen(page);
        await expect(page.getByTestId("attachment-summary")).toContainText("2 attachments");
        expect(await pasteComposerTestImage(page)).toBe(true);
        await expect(page.getByTestId("attachment-summary")).toContainText("3 attachments");
        await sendComposerWithButton(page);
        await expectComposerText(page, "");
      });

      await test.step("sending inside fullscreen and orientation changes preserve selection and clear editor", async () => {
        await writeCompactDraft(page, "First line\nSecond line\nThird line");
        await enterComposerFullscreen(page);
        await writeCompactDraft(page, "Short draft");
        await expectComposerFullscreenControls(page);
        await selectComposerDraftRange(page, 0, 5);
        await resizeComposerViewport(page, "landscape");
        await expectComposerFullscreenControls(page);
        await expectComposerDraftSelection(page, 0, 5);
        await expectComposerText(page, "Short draft");
        await expectComposerFocused(page);
        await resizeComposerViewport(page, "portrait");
        await sendComposerWithButton(page);
        await expectComposerText(page, "");
        await expectWorkspaceHeaderVisible(page);
        await expect(page.getByTestId("composer-fullscreen")).toHaveCount(0);
        const reply = await agent.client.waitForFinish(agent.agentId, 15_000);
        expect(reply.status).toBe("idle");
        await expectAgentIdle(page);

        await writeCompactDraft(page, "First line\nSecond line\nThird line");
        await enterComposerFullscreen(page);
        await writeCompactDraft(page, "Typed inside fullscreen");
        await expect(page.getByRole("button", { name: "Send message", exact: true })).toBeEnabled();
        await exitComposerFullscreen(page);
        await expectWorkspaceHeaderVisible(page);
        await expectComposerText(page, "Typed inside fullscreen");
        await writeCompactDraft(page, "Typed inside fullscreen, finished inline");
        await sendComposerWithButton(page);
        await expectComposerText(page, "");
        const inlineReply = await agent.client.waitForFinish(agent.agentId, 15_000);
        expect(inlineReply.status).toBe("idle");
        await expectAgentIdle(page);
      });

      await test.step("fullscreen Send follows visual viewport shrink and pan", async () => {
        await writeCompactDraft(page, "First line\nSecond line\nThird line");
        await enterComposerFullscreen(page);
        await expectComposerFullscreenFitsVisibleViewport(page);
        await shrinkVisibleViewport(page);
        await expectComposerFullscreenFitsVisibleViewport(page);
        await panVisibleViewport(page);
        await expectComposerFullscreenFitsVisibleViewport(page);
      });
    } finally {
      await agent.cleanup();
    }
  });

  test("a dismissed send error stays gone and the next rejection shows", async ({ page }) => {
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "composer-dismiss-error-",
      title: "Dismiss send error",
      featureValues: { mockPromptRejections: 2 },
    });
    try {
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);
      await fillComposerDraft(page, "Rejected twice, then accepted.");

      await sendComposerWithButton(page);
      await expect(composerError(page)).toContainText("Requested mock prompt rejection");
      await dismissComposerError(page);
      await expectComposerText(page, "Rejected twice, then accepted.");

      await sendComposerWithButton(page);
      await expect(composerError(page)).toContainText("Requested mock prompt rejection");
      await dismissComposerError(page);

      await sendComposerWithButton(page);
      await expectComposerText(page, "");
      await expect(composerError(page)).toHaveCount(0);
    } finally {
      await agent.cleanup();
    }
  });

  test("a refused Reload agent keeps saying why after its toast has gone", async ({ page }) => {
    const refusal = "Provider needs an API key before it can start";
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "composer-reload-error-",
      title: "Reload error",
    });
    const gate = await installDaemonWebSocketGate(page);
    const toast = page.getByTestId("app-toast-message");
    try {
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);

      await test.step("the reason stays on the agent", async () => {
        refuseNextReload(gate, refusal);
        await reloadAgentFromTabMenu(page, agent.agentId);
        await expect(toast).toContainText(refusal);
        await expect(toast).toHaveCount(0, { timeout: 20_000 });
        await expect(composerError(page)).toContainText(refusal);
      });

      await test.step("a Reload that works clears it", async () => {
        await reloadAgentFromTabMenu(page, agent.agentId);
        await expect(toast).toContainText("Reloaded agent");
        await expect(composerError(page)).toHaveCount(0);
      });
    } finally {
      await agent.cleanup();
    }
  });

  test("fullscreen submit rejection retains the editable draft and supports retry", async ({
    page,
  }) => {
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "composer-fullscreen-retry-",
      title: "Fullscreen retry",
      featureValues: { mockPromptRejections: 1 },
    });
    const draft = "First line\nSecond line\nThird line";
    try {
      await resizeComposerViewport(page, "portrait");
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);
      await writeCompactDraft(page, draft);
      await enterComposerFullscreen(page);
      await sendComposerWithButton(page);
      await expectWorkspaceHeaderVisible(page);
      await expect(page.getByRole("alert")).toHaveText("Requested mock prompt rejection");

      await enterComposerFullscreen(page);
      const frame = page.getByTestId("composer-fullscreen");
      await expect(frame.getByRole("alert")).toBeInViewport();
      await expectComposerText(page, draft);
      await expectComposerEditable(page);
      const sendButton = page.getByRole("button", { name: "Send message", exact: true });
      await expect(sendButton).toBeEnabled();
      await expect(sendButton).toBeInViewport();

      await sendComposerWithButton(page);
      await expectComposerText(page, "");
      await expectWorkspaceHeaderVisible(page);
    } finally {
      await agent.cleanup();
    }
  });

  test("fullscreen Send keeps configured queue behavior and editing queued draft restores it with focus hint", async ({
    page,
  }) => {
    await configureComposerQueueSend(page);
    await resizeComposerViewport(page, "portrait");
    const agent = await startRunningMockAgent(page, {
      prefix: "composer-fullscreen-queue-",
      model: "one-minute-stream",
      prompt: "Stay running for fullscreen queue test.",
    });
    try {
      await test.step("fullscreen queue send queues the prompt and returns to chat", async () => {
        await writeCompactDraft(page, "Queued first line\nSecond line\nThird line");
        await enterComposerFullscreen(page);
        await expectComposerFullscreenControls(page);
        await queueComposerWithButton(page);
        await expectComposerText(page, "");
        await expectWorkspaceHeaderVisible(page);
        await expectQueuedMessageButton(page);
      });

      await test.step("editing a queued multiline draft restores it with the focus hint", async () => {
        const draft = "Please review the latest changes.\nPlease review the latest changes.";
        await fillComposerDraft(page, draft);
        await queueComposerWithButton(page);
        await expectComposerText(page, "");
        await blurComposerInput(page);
        await expect(page.getByText(/ to focus$/)).toBeVisible();
        await editQueuedMessage(page, draft);
        await expectComposerText(page, draft);
        await expectComposerFocused(page);
      });
    } finally {
      await agent.cleanup();
    }
  });

  test("a caret inside an unpublished edit survives a breakpoint remount", async ({ page }) => {
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "composer-remount-caret-",
      title: "Remount caret",
    });
    try {
      await resizeComposerViewport(page, "portrait");
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);
      await writeCompactDraft(page, "Short draft");
      await selectComposerDraftRange(page, 5, 5);
      await pausePageClock(page);
      await composerLocator(page).press("X");
      await resizeComposerViewport(page, "landscape");
      await page.clock.resume();
      await expectComposerText(page, "ShortX draft");
      await expectComposerDraftSelection(page, 6, 6);
      await expectComposerFocused(page);
      await composerLocator(page).press("Y");
      await expectComposerText(page, "ShortXY draft");
    } finally {
      await agent.cleanup();
    }
  });

  test("retained agent tabs preserve fullscreen editing, capacity, and compact sidebar layering", async ({
    page,
  }) => {
    const workspace = await seedWorkspace({ repoPrefix: "composer-retained-fullscreen-" });
    try {
      const first = await createMockIdleAgent(workspace.client, {
        cwd: workspace.repoPath,
        workspaceId: workspace.workspaceId,
        title: "First retained chat",
      });
      const second = await createMockIdleAgent(workspace.client, {
        cwd: workspace.repoPath,
        workspaceId: workspace.workspaceId,
        title: "Second retained chat",
      });
      await openWorkspaceWithAgents(page, [first, second]);
      await resizeComposerViewport(page, "portrait");

      await test.step("compact sidebar over fullscreen leaves the exit action alone", async () => {
        const draft = "Line one\nLine two\nLine three";
        await writeCompactDraft(page, draft);
        await enterComposerFullscreen(page);
        await expectWorkspaceHeaderHidden(page);
        await openMobileAgentSidebarWithKeyboard(page);
        await expectMobileAgentSidebarVisible(page);
        await page.keyboard.press("Escape");
        await closeMobileAgentSidebar(page);
        await expectMobileAgentSidebarHidden(page);
        await expectComposerFullscreenControls(page);
        await expectComposerText(page, draft);
        await exitComposerFullscreen(page);
        await expectWorkspaceHeaderVisible(page);
      });

      await test.step("retained inline long draft keeps send reachable after switching tabs", async () => {
        const longDraft = "Retained long line\n".repeat(40);
        await writeCompactDraft(page, longDraft);
        await activateRetainedComposerTab(page, first.title);
        await writeCompactDraft(page, "Other visible draft");
        await activateRetainedComposerTab(page, second.title);
        await expectComposerText(page, longDraft);
        await expect(
          page.getByRole("button", { name: "Send message", exact: true }),
        ).toBeInViewport();
      });

      await test.step("retained fullscreen editing, selection, and paste survive tab switches and viewport zoom", async () => {
        const draft = "Live first line\nLive second line\nLive third line";
        await writeCompactDraft(page, draft);
        await enterComposerFullscreen(page);
        await expectWorkspaceHeaderHidden(page);
        await selectComposerDraftRange(page, 4, 17);
        await resizeComposerViewport(page, "landscape");
        await switchComposerTabWithKeyboard(page, "previous");
        await expect(
          page.getByRole("button", { name: "Exit fullscreen", exact: true }),
        ).toHaveCount(0);
        await composerLocator(page).press("Escape");
        await switchComposerTabWithKeyboard(page, "next");
        await expectComposerFullscreenControls(page);
        await switchComposerTabWithKeyboard(page, "previous");
        await expect(
          page.getByRole("button", { name: "Exit fullscreen", exact: true }),
        ).toHaveCount(0);
        await resizeComposerViewport(page, "portrait");
        await expectWorkspaceHeaderVisible(page);
        await writeCompactDraft(page, "Other tab draft");
        await shrinkVisibleViewport(page);
        await activateRetainedComposerTab(page, second.title);
        await expectComposerFullscreenControls(page);
        await expectWorkspaceHeaderHidden(page);
        await expectComposerText(page, draft);
        await expectComposerFullscreenFitsVisibleViewport(page);
        await expectComposerDraftSelection(page, 4, 17);
        await expectComposerFocused(page);
        expect(await pasteComposerTestImage(page)).toBe(true);
        await exitComposerFullscreen(page);
        await expectAttachmentPill(page, "composer-image-attachment-pill");
      });
    } finally {
      await workspace.cleanup();
    }
  });
});

test.describe("Composer attachments", () => {
  test("large clipboard text uploads exact bytes and retries a real upload failure", async ({
    page,
    withWorkspace,
  }, testInfo) => {
    test.setTimeout(120_000);
    const uploads = await observeFileUploads(page);
    const workspace = await withWorkspace({ prefix: "attach-large-paste-" });
    await workspace.navigateTo();
    await clickNewChat(page);
    await expectComposerVisible(page);
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await fillComposerDraft(page, "keep this draft");
    const text = "中文🙂 code\r\n  ".repeat(100_000);
    await page.evaluate((value) => navigator.clipboard.writeText(value), text);
    await page.keyboard.press("ControlOrMeta+V");
    await expect(page.getByTestId("composer-file-attachment-pill")).toHaveCount(1);
    await expectComposerText(page, "keep this draft");
    await expect.poll(() => uploads.uploadedPaths.length).toBe(1);
    expect(await readFile(uploads.uploadedPaths[0], "utf8")).toBe(text);
    await page.screenshot({ path: testInfo.outputPath("large-paste-attached.png") });

    // Corrupt one size declaration so the real daemon rejects the transferred bytes.
    uploads.failNextUpload();
    await page.evaluate((value) => navigator.clipboard.writeText(value), text);
    await page.keyboard.press("ControlOrMeta+V");
    const failed = page.getByTestId("composer-failed-file-attachment");
    await expect(failed).toBeVisible();
    await expect(failed).toContainText("Upload failed. Retry or remove.");
    await expectComposerText(page, "keep this draft");
    await expect(page.getByRole("button", { name: "Send message", exact: true })).toBeDisabled();
    await page.screenshot({ path: testInfo.outputPath("large-paste-upload-failed.png") });
    // Replace the clipboard to prove retry retains the original content.
    await page.evaluate(() => navigator.clipboard.writeText("different clipboard"));
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(page.getByTestId("composer-failed-file-attachment")).toHaveCount(0);
    await expect(page.getByTestId("composer-file-attachment-pill")).toHaveCount(2);
    await expect.poll(() => uploads.uploadedPaths.length).toBe(2);
    expect(await readFile(uploads.uploadedPaths[1], "utf8")).toBe(text);
    await expectComposerText(page, "keep this draft");
    await expect(page.getByRole("button", { name: "Send message", exact: true })).toBeEnabled();
    await page.screenshot({ path: testInfo.outputPath("large-paste-retried.png") });
  });
  test("pastes, drops, attaches, previews, and removes files and images while keeping drafts", async ({
    page,
    withWorkspace,
  }) => {
    test.setTimeout(90_000);
    const workspace = await withWorkspace({ prefix: "composer-attachments-" });
    await workspace.navigateTo();
    await clickNewChat(page);
    await expectComposerVisible(page);

    await test.step("pasting copied document text keeps text and attaches image", async () => {
      const text = "Copied paragraph with 한글.\nSecond line.";
      await pasteClipboardIntoComposer({
        page,
        text,
        html: "<p>Copied paragraph with 한글.</p><p>Second line.</p>",
        png: MINIMAL_PNG,
      });
      await expectComposerText(page, text);
      await expectAttachmentPill(page, "composer-image-attachment-pill");
      await removeAttachmentPill(page, "composer-image-attachment-pill", "Remove image attachment");
      await fillComposerDraft(page, "");
    });

    await test.step("pasting image without text leaves draft empty", async () => {
      await pasteClipboardIntoComposer({ page, png: MINIMAL_PNG });
      await expectAttachmentPill(page, "composer-image-attachment-pill");
      await expectComposerText(page, "");
      await removeAttachmentPill(page, "composer-image-attachment-pill", "Remove image attachment");
    });

    await test.step("attaches image from menu, previews in lightbox, removes it, and drops JSON", async () => {
      await openAttachmentMenu(page);
      await expect(page.getByTestId("message-input-attachment-menu-item-image")).toBeVisible();
      await expect(page.getByTestId("message-input-attachment-menu-item-github")).toBeVisible();
      await page.keyboard.press("Escape");

      await attachImageFromMenu(page, TEST_IMAGE);
      await expectAttachmentPill(page, "composer-image-attachment-pill");
      await openImageLightbox(page);
      await closeImageLightbox(page);

      await removeAttachmentPill(page, "composer-image-attachment-pill", "Remove image attachment");
      await expect(page.getByTestId("composer-image-attachment-pill")).toHaveCount(0);
      await blurComposerInput(page);
      await expectComposerNotFocused(page);
      await dropFileOnComposer(page, TEST_JSON);
      await expectAttachmentPill(page, "composer-file-attachment-pill");
      await expectComposerFocused(page);
    });

    await test.step("pastes markdown file, drops image, and handles mixed paste", async () => {
      const file = {
        name: "notes.md",
        mimeType: "text/markdown",
        buffer: Buffer.from("# Clipboard notes"),
      };
      expect(await pasteFilesIntoComposer(page, [file])).toBe(true);
      await expect(page.getByText(file.name, { exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: file.name, exact: true })).toBeVisible();
      await expectComposerText(page, "");

      await blurComposerInput(page);
      await expectComposerNotFocused(page);
      await dropFileOnComposer(page, TEST_IMAGE);
      await expectAttachmentPill(page, "composer-image-attachment-pill");
      await expectComposerFocused(page);

      await removeAttachmentPill(page, "composer-image-attachment-pill", "Remove image attachment");
      await expect(page.getByTestId("composer-image-attachment-pill")).toHaveCount(0);
      const clipboardJson = { ...TEST_JSON, name: "clipboard.json" };
      await pasteFilesIntoComposer(page, [clipboardJson, TEST_IMAGE]);
      await expect(
        page.getByRole("button", { name: clipboardJson.name, exact: true }),
      ).toBeVisible();
      await expectAttachmentPill(page, "composer-image-attachment-pill");

      const mixedJson = { ...TEST_JSON, name: "mixed.json" };
      const cancelled = await pasteFilesIntoComposer(page, [mixedJson, TEST_IMAGE], {
        text: "copied text",
      });
      expect(cancelled).toBe(true);
      await expectComposerText(page, "");
    });

    await test.step("compact Plus menu opens sheet and GitHub combobox renders lazily", async () => {
      await expect(page.getByTestId("combobox-desktop-container")).not.toBeVisible();
      await openGithubPickerFromMenu(page);
      await expect(page.getByPlaceholder("Search issues and PRs...")).toBeVisible({
        timeout: 5_000,
      });
      await expect(
        page.getByTestId("combobox-empty-text").or(page.getByText("Searching...")),
      ).toBeVisible({ timeout: 10_000 });
      await page.keyboard.press("Escape");

      await page.setViewportSize({ width: 390, height: 844 });
      await openAttachmentMenu(page);
      await expect(page.getByText("Add attachment", { exact: true })).toBeVisible();
      await expect(page.getByRole("menuitem", { name: "Add image", exact: true })).toBeVisible();
      await expect(page.getByRole("menuitem", { name: "Upload file", exact: true })).toBeVisible();
    });
  });

  test("selected file shows a loading attachment until upload is acknowledged", async ({
    page,
    withWorkspace,
  }) => {
    const upload = await controlFileUploadCompletion(page);
    const workspace = await withWorkspace({ prefix: "attach-upload-pending-" });
    await workspace.navigateTo();
    await clickNewChat(page);
    await expectComposerVisible(page);

    upload.hold();
    await attachFileFromMenu(page, TEST_JSON);
    await upload.waitForUpload();

    const pending = page.getByTestId("composer-pending-file-attachment");
    await expect(pending).toContainText(TEST_JSON.name);
    await expect(pending.getByRole("progressbar")).toBeVisible();
    await expect(page.getByTestId("composer-file-attachment-pill")).toHaveCount(0);

    upload.complete();
    await expect(pending).toHaveCount(0);
    await expect(page.getByTestId("composer-file-attachment-pill")).toContainText(TEST_JSON.name);
    await expectComposerEditable(page);
  });

  test("Send waits for an image that is still being added", async ({ page, withWorkspace }) => {
    const workspace = await withWorkspace({ prefix: "attach-image-pending-" });
    await workspace.navigateTo();
    await clickNewChat(page);
    await expectComposerVisible(page);
    await fillComposerDraft(page, "What is in this photo?");
    const send = page.getByRole("button", { name: "Send message", exact: true });
    await expect(send).toBeEnabled();

    const chooser = await openImageChooserFromMenu(page);
    await expect(send).toBeDisabled();

    await chooser.setFiles([TEST_IMAGE]);
    await expectAttachmentPill(page, "composer-image-attachment-pill");
    await expect(send).toBeEnabled();
  });

  test("Send cannot stop a running agent while an image is still being added", async ({ page }) => {
    const agent = await startRunningMockAgent(page, {
      prefix: "attach-image-running-",
      model: "one-minute-stream",
      prompt: "Stay running while an image is added.",
    });
    try {
      await fillComposerDraft(page, "What is in this photo?");
      const send = page.getByRole("button", { name: /^(send|queue|interrupt)\b/i });
      await expect(send).toBeEnabled();

      const chooser = await openImageChooserFromMenu(page);
      await expect(send).toBeDisabled();

      await chooser.setFiles([TEST_IMAGE]);
      await expectAttachmentPill(page, "composer-image-attachment-pill");
      await expect(send).toBeEnabled();
      await expectInlineWorkingIndicator(page);
    } finally {
      await agent.cleanup();
    }
  });

  test("an image that cannot be saved shows an error and keeps the draft", async ({
    page,
    withWorkspace,
  }) => {
    await failImageSaves(page);
    const workspace = await withWorkspace({ prefix: "attach-image-failure-" });
    await workspace.navigateTo();
    await clickNewChat(page);
    await expectComposerVisible(page);
    await fillComposerDraft(page, "What is in this photo?");

    await attachImageFromMenu(page, TEST_IMAGE);

    await expect(page.getByText("Failed to select image", { exact: true })).toBeVisible();
    await expect(page.getByTestId("composer-image-attachment-pill")).toHaveCount(0);
    await expectComposerText(page, "What is in this photo?");
    await expect(page.getByRole("button", { name: "Send message", exact: true })).toBeEnabled();
  });

  test("drops files in New Workspace and locks the composer while creating an agent", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const serverId = getServerId();
    const agentCreatedDelay = await delayBrowserAgentCreatedStatus(page);
    const workspace = await seedWorkspace({ repoPrefix: "attach-new-workspace-lock-" });
    try {
      await gotoAppShell(page);
      await waitForSidebarHydration(page);
      await switchWorkspaceViaSidebar({ page, serverId, workspaceId: workspace.workspaceId });

      await openNewWorkspaceComposer(page, {
        projectKey: workspace.projectKey,
        projectDisplayName: workspace.projectDisplayName,
      });

      await blurComposerInput(page);
      await expectComposerNotFocused(page);
      await dropFileOnComposer(page, TEST_JSON);
      await expectAttachmentPill(page, "composer-file-attachment-pill");
      await expectComposerFocused(page);

      await fillComposerDraft(page, "lock test prompt");
      const createButton = page
        .getByTestId("message-input-root")
        .getByRole("button", { name: "Create" });
      await expect(createButton).toBeVisible({ timeout: 30_000 });
      await createButton.click();

      await agentCreatedDelay.waitForCreateRequest();
      await agentCreatedDelay.waitForDelayedCreatedStatus();
      await expectComposerDisabled(page);
      await expectAttachButtonDisabled(page);

      agentCreatedDelay.release();
      await expectComposerEditable(page);
    } finally {
      agentCreatedDelay.release();
      await workspace.cleanup();
    }
  });

  test("queues while running, keeps file-create Escape from interrupting, and preserves draft on Escape interrupt", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const agent = await startRunningMockAgent(page, {
      prefix: "attach-interrupt-",
      model: "one-minute-stream",
      prompt: "Stay running for queue, file-create Escape, and interrupt tests.",
    });
    try {
      await test.step("submitting while running queues the message and clears the draft", async () => {
        await fillComposerDraft(page, "queued draft text");
        await sendDraftToQueue(page);
        await expectQueuedMessageButton(page);
        await expectComposerText(page, "");
      });

      await test.step("Escape cancels file creation without interrupting the running agent", async () => {
        await openFileExplorer(page);
        await page.getByTestId("files-new-file").click();
        const nameInput = page.getByTestId("file-explorer-name-input");
        await expect(nameInput).toBeVisible();
        await nameInput.press("Escape");
        await expect(nameInput).toBeHidden();
        await expect(page.getByRole("button", { name: /stop|cancel/i }).first()).toBeVisible();
      });

      await test.step("Escape interrupt cancels the running agent and preserves composer draft", async () => {
        await fillComposerDraft(page, "preserve me");
        await pressInterruptShortcut(page);
        await expectAgentIdle(page, 15_000);
        await expectComposerText(page, "preserve me");
      });
    } finally {
      await agent.cleanup();
    }
  });
});

const githubAuthEnv = resolveGithubDaemonAuthEnv();

isolatedHostTest.describe("Composer GitHub attachments", () => {
  isolatedHostTest.skip(!githubAuthEnv, "GitHub auth not available in this environment");
  isolatedHostTest.use({ e2eIsolatedHostEnvironment: githubAuthEnv ?? {} });

  isolatedHostTest(
    "attaches an issue and a pull request from the repository picker",
    async ({ page }) => {
      isolatedHostTest.setTimeout(120_000);
      const ghRepo = await createTempGithubRepo({
        category: "attachments",
        issues: [{ title: "fix: attachment issue" }],
        prs: [{ title: "feat: attachment pull request", state: "open" }],
      });
      const handle = await openGithubWorkspace(page, ghRepo.prs[0].localPath);
      try {
        await clickNewChat(page);
        await expectComposerVisible(page);
        await selectGithubOption(page, "", `issue:${ghRepo.issues[0].number}`);
        await expectGithubAttachmentPill(page, ghRepo.issues[0]);
        await selectGithubOption(page, "", `change_request:${ghRepo.prs[0].number}`);
        await expectGithubAttachmentPill(page, ghRepo.prs[0]);
        await expectGithubAttachmentPill(page, ghRepo.issues[0]);
      } finally {
        await handle.cleanup();
        await ghRepo.cleanup();
      }
    },
  );
});

test.describe("Composer autocomplete, mentions, and recall", () => {
  test("completes file and skill pills, preserves email formats, and recalls sent messages", async ({
    page,
  }) => {
    test.setTimeout(150_000);
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    const gate = await installDaemonWebSocketGate(page);
    installCommandsTransformer(gate, () => ({
      commands: [
        ...TEST_COMMANDS,
        { name: "compact", description: "Compact the conversation", argumentHint: "" },
      ],
      error: null,
    }));
    const session = await seedMockAgentWorkspace({
      repoPrefix: "composer-pills-recall-",
      title: "Composer pills and recall",
      repo: {
        files: [
          { path: RELEASE_NOTES, content: "# Notes\n" },
          { path: "example.org", content: "A file matching the email domain.\n" },
        ],
      },
    });
    const prompt = `/compact Read @"${RELEASE_NOTES}" then /review it`;
    const pillLabels = ["/compact", "release notes.md", "/review"];
    const message = page.getByTestId("user-message").first();
    try {
      await openAgentRoute(page, session);
      await expectComposerEditable(page);
      await composerLocator(page).click();

      await test.step("file, command and skill pills insert source text and remove on Backspace", async () => {
        await pickSuggestion(page, "/comp", "/compact");
        await expectComposerText(page, "/compact ");
        await expect(composerPill(page, "/compact")).toBeVisible();

        await pickSuggestion(page, "Read @release", RELEASE_NOTES);
        await expectComposerText(page, `/compact Read @"${RELEASE_NOTES}" `);
        await expect(composerPill(page, "release notes.md")).toBeVisible();

        await page.keyboard.press("Backspace");
        await expectComposerText(page, `/compact Read @"${RELEASE_NOTES}"`);
        await page.keyboard.press("Backspace");
        await expectComposerText(page, "/compact Read ");
        await expect(composerPill(page, "release notes.md")).toHaveCount(0);

        await pickSuggestion(page, "@release", RELEASE_NOTES);
        await expectComposerText(page, `/compact Read @"${RELEASE_NOTES}" `);

        await page.keyboard.type("then /rev", { delay: 40 });
        await expect(autocompletePopover(page).getByText("/review", { exact: true })).toBeVisible({
          timeout: 30_000,
        });
        await page.keyboard.press("Tab");
        await expectComposerText(page, `/compact Read @"${RELEASE_NOTES}" then /review `);
        await expect(composerPill(page, "/review")).toBeVisible();
        await page.keyboard.type("it");
      });

      await test.step("the sent message shows the composer's pills while pending, once echoed and after reload", async () => {
        const send = gate.routeClientRequests(
          holdSends,
          "The send is held to observe the pending row",
        );
        await page.keyboard.press("Enter");
        await send.waitForHeldRequest();
        await expect(message).toHaveAttribute("aria-busy", "true");
        await expectSentPills(message, pillLabels);

        send.release();
        send.remove();
        await expect(message).toHaveAttribute("aria-busy", "false", { timeout: 30_000 });
        await expectSentPills(message, pillLabels);
        await expectComposerText(page, "");
        const reply = await session.client.waitForFinish(session.agentId, 15_000);
        expect(reply.status).toBe("idle");

        await page.reload();
        await expect(message.getByTestId("user-message-timestamp")).toBeAttached({
          timeout: 30_000,
        });
        await expectSentPills(message, pillLabels);
        await expectComposerEditable(page);
      });

      await test.step("Chat Find matches the directory a file pill leaves out", async () => {
        await openChatFind(page);
        await chatFindQuery(page).fill("docs/release");
        await expect(chatFindStatus(page)).toHaveText("1 of 1");
        await expectChatFindHighlight(page, "release notes.md");
        await page.keyboard.press("Escape");
        await expect(chatFindQuery(page)).toHaveCount(0);
      });

      await test.step("selection, Copy, recall and rewind give back the text as written", async () => {
        expect(await copyByDragging(page, message)).toBe(prompt);
        expect(await copyWithButton(page, message)).toBe(prompt);

        await composerLocator(page).click();
        await composerLocator(page).press("ArrowUp");
        await expectComposerText(page, prompt);
        await composerLocator(page).press("ArrowDown");
        await expectComposerText(page, "");

        await rewindConversationAt(message, sentPills(message).first());
        await expect(page.getByTestId("user-message")).toHaveCount(0, { timeout: 30_000 });
        await expectComposerText(page, prompt);
        await expect(composerPill(page, "release notes.md")).toBeVisible();
        await fillComposerDraft(page, "");
      });

      await test.step("picking a file in the middle of a draft keeps the caret after it", async () => {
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
        await expectComposerDraftSelection(page, picked.length, picked.length);
      });

      await test.step("Undo and Redo restore a mouse-picked file mention and caret", async () => {
        await fillComposerDraft(page, "Review @README");
        await autocompletePopover(page).getByText("README.md", { exact: true }).click();
        await expectComposerText(page, 'Review @"README.md" ');

        await undoComposerEdit(page);
        await expectComposerText(page, "Review @README");
        await redoComposerEdit(page);
        await expectComposerText(page, 'Review @"README.md" ');

        await undoComposerEdit(page);
        await composerLocator(page).pressSequentially(".m");
        await expectComposerText(page, "Review @README.m");
      });

      await test.step("Enter sends email formats intact while still completing file mentions", async () => {
        for (const email of [
          "user <12345+user@noreply.example.org>",
          "alice@example.org",
          "noreply+@example.org",
        ]) {
          await selectReadmeMention(page);
          await fillComposerDraft(page, email);
          await expect(autocompletePopover(page)).toHaveCount(0);
          await composerLocator(page).press("Enter");
          await expectComposerText(page, "");
          await expect(page.getByText(email, { exact: true })).toBeVisible();
          const reply = await session.client.waitForFinish(session.agentId, 15_000);
          expect(reply.status).toBe("idle");
          await expectVisibleAgentSurfacesIdle(page);
        }
      });

      await test.step("recall walks sent history, edits, supports undo/redo, and delays slash picker until edited", async () => {
        const baseCount = await page.getByTestId("user-message").count();
        await expectSentUserMessage(page, "fix the auth bug", baseCount + 1);
        await expectSentUserMessage(page, "add tests", baseCount + 2);

        await composerLocator(page).press("ArrowUp");
        await expectComposerText(page, "add tests");
        await composerLocator(page).press("ArrowUp");
        await expectComposerText(page, "fix the auth bug");
        await composerLocator(page).press("ArrowDown");
        await expectComposerText(page, "add tests");
        await composerLocator(page).press("ArrowDown");
        await expectComposerText(page, "");

        await composerLocator(page).press("ArrowUp");
        await typeIntoFocusedComposer(page, " for login");
        await expectComposerText(page, "add tests for login");
        await composerLocator(page).press("ArrowUp");
        await expectComposerText(page, "add tests for login");

        await expect(page.getByRole("button", { name: "Send message", exact: true })).toBeEnabled();
        await composerLocator(page).press("Enter");
        await expect(page.getByTestId("user-message")).toHaveCount(baseCount + 3, {
          timeout: 30_000,
        });
        await expect(page.getByTestId("user-message").last()).toContainText("add tests for login");

        await composerLocator(page).press("ArrowUp");
        await expectComposerText(page, "add tests for login");
        await composerLocator(page).press("ArrowDown");
        await expectComposerText(page, "");
        await undoComposerEdit(page);
        await expectComposerText(page, "add tests for login");
        await redoComposerEdit(page);
        await expectComposerText(page, "");

        const reply = await session.client.waitForFinish(session.agentId, 15_000);
        expect(reply.status).toBe("idle");
        await expectVisibleAgentSurfacesIdle(page);
        await expectSentUserMessage(page, "/tdd", baseCount + 4, "button");

        await composerLocator(page).press("ArrowUp");
        await expectComposerText(page, "/tdd");
        await expect(autocompletePopover(page)).toHaveCount(0);

        await typeIntoFocusedComposer(page, "x");
        await expect(autocompletePopover(page).first()).toBeVisible({ timeout: 30_000 });
      });
    } finally {
      await session.cleanup();
    }
  });

  test("keeps the first prompt's pills while the draft's new agent lists its commands", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const gate = await installDaemonWebSocketGate(page);
    installCommandsTransformer(gate);
    const agentCommands = gate.routeClientRequests(
      (request) =>
        request.type === "list_commands_request" && !("draftConfig" in request) ? "hold" : null,
      "The agent's command list is held to observe the handoff",
    );
    const workspace = await seedWorkspace({
      repoPrefix: "composer-pills-handoff-",
      repo: { files: [{ path: RELEASE_NOTES, content: "# Notes\n" }] },
    });
    const message = page.getByTestId("user-message").first();
    try {
      await gotoAppShell(page);
      await waitForSidebarHydration(page);
      await switchWorkspaceViaSidebar({
        page,
        serverId: getServerId(),
        workspaceId: workspace.workspaceId,
      });
      await clickNewChat(page);
      await selectModel(page, "one-minute-stream");
      await composerLocator(page).click();
      await pickSuggestion(page, "Read @release", RELEASE_NOTES);
      await page.keyboard.type("then /rev", { delay: 40 });
      await expect(autocompletePopover(page).getByText("/review", { exact: true })).toBeVisible({
        timeout: 30_000,
      });
      await page.keyboard.press("Tab");
      await expect(autocompletePopover(page)).toBeHidden();
      const paintedPills = await recordSentPillFrames(page);
      await page.keyboard.press("Enter");

      await expect(message).toBeVisible({ timeout: 30_000 });
      await expectSentPills(message, ["release notes.md", "/review"]);
      await agentCommands.waitForHeldRequest();
      await expect(message).toHaveAttribute("aria-busy", "false", { timeout: 30_000 });
      await expectSentPills(message, ["release notes.md", "/review"]);

      agentCommands.release();
      agentCommands.remove();
      await composerLocator(page).click();
      await page.keyboard.type("/rev", { delay: 40 });
      await expect(autocompletePopover(page).getByText("/review", { exact: true })).toBeVisible({
        timeout: 30_000,
      });
      expect(await paintedPills()).toEqual(["release notes.md | /review"]);
    } finally {
      await workspace.cleanup();
    }
  });

  test("inserts suggested commands from assistant messages without sending or refetching", async ({
    page,
  }) => {
    const gate = await installDaemonWebSocketGate(page);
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
      await expect.poll(() => getAgentCommandRequests(gate).length).toBe(1);

      await attachFileFromMenu(page, {
        name: "note.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("attachment"),
      });
      await expect(page.getByTestId("composer-file-attachment-pill")).toContainText("note.txt");

      await message.getByRole("link", { name: "/mock", exact: true }).click();
      await expectComposerText(page, "/mock ");
      await expect(autocompletePopover(page)).toHaveCount(0);
      await expectComposerFocused(page);

      await message.getByRole("link", { name: "Run mock" }).click();
      await expectComposerText(page, "/mock /mock ");
      await expect(autocompletePopover(page)).toHaveCount(0);
      await expectComposerFocused(page);
      await expect(page.getByTestId("composer-file-attachment-pill")).toContainText("note.txt");

      await composerLocator(page).fill("draft");
      await selectComposerDraftRange(page, 0, 0);
      await message.getByRole("link", { name: "/mock", exact: true }).click();
      await composerLocator(page).pressSequentially("argument");
      await expectComposerText(page, "draft /mock argument");

      await composerLocator(page).fill("/");
      await expect(autocompletePopover(page)).toContainText("/mock");
      expect(getAgentCommandRequests(gate)).toHaveLength(1);
    } finally {
      await session.cleanup();
    }
  });

  test("filters slash commands, uses live caret and input, resets arrow choice, and follows composer placement", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1928, height: 1044 });
    const gate = await installDaemonWebSocketGate(page);
    installCommandsTransformer(gate);
    const session = await seedMockAgentWorkspace({
      repoPrefix: "autocomplete-filtering-",
      title: "Autocomplete filtering",
    });
    try {
      await openAgentRoute(page, session);
      await expectWorkspaceTabVisible(page, session.agentId);
      await expect(page.getByTestId("sidebar-search")).toBeVisible({ timeout: 30_000 });
      const input = composerLocator(page);
      await expect(input).toBeEditable({ timeout: 30_000 });
      const popover = page.getByTestId("composer-autocomplete-popover");

      await test.step("filtering and backspacing update matching slash commands while popover stays visible", async () => {
        await input.fill("/hea");
        await expect(popover.getByText("/heapdump", { exact: true }).first()).toBeVisible({
          timeout: 30_000,
        });
        await expect(popover.getByText("/hello", { exact: true })).toHaveCount(0);
        await input.press("Backspace");
        await expectComposerText(page, "/he");
        await expect(popover.getByText("/hello", { exact: true }).first()).toBeVisible({
          timeout: 30_000,
        });

        await input.fill("/");
        await expect(popover.getByText("/help", { exact: true }).first()).toBeVisible({
          timeout: 30_000,
        });
        await page.keyboard.type("tdd", { delay: 40 });
        await expect(popover).toBeVisible();
        await expect(popover.getByText("/tdd", { exact: true }).first()).toBeVisible({
          timeout: 30_000,
        });
        await expect(popover.getByText("/help", { exact: true })).toHaveCount(0);
      });

      await test.step("forgets an arrow-key choice once the search changes", async () => {
        await input.fill("/");
        await expect(popover.getByText("/tdd", { exact: true }).first()).toBeVisible({
          timeout: 30_000,
        });
        await input.press("ArrowDown");
        await input.press("ArrowDown");
        await input.press("h");
        await expect(
          popover.filter({
            has: page.getByText("/help", { exact: true }),
            hasNot: page.getByText(/^\/(tdd|exit)$/),
          }),
        ).toBeVisible();
        await input.press("Backspace");
        await expectComposerText(page, "/");
        await expect(popover.getByText("/tdd", { exact: true }).first()).toBeVisible();
        await input.press("Enter");
        await expectComposerText(page, "/tdd ");
        await expectWorkspaceTabVisible(page, session.agentId);
      });

      await test.step("uses the live cursor when accepting a slash command", async () => {
        await input.fill("/");
        await page.keyboard.type("tdd", { delay: 100 });
        await expect(popover.getByText("/tdd", { exact: true }).first()).toBeVisible({
          timeout: 30_000,
        });
        await moveComposerCaretAndPressBeforeRender(page, { offset: 0, key: "Tab" });
        await expectComposerText(page, "/tdd");
        expect(await readComposerSelection(page)).toEqual({ start: 0, end: 0 });
      });

      await test.step("uses the live input when clicking a slash command", async () => {
        await input.fill("/td");
        const option = popover.getByText("/tdd", { exact: true }).first();
        await expect(option).toBeVisible({ timeout: 30_000 });
        await typeInComposerAndClickBeforeRender(page, {
          edit: { text: "/tdd suffix", caret: 4 },
          click: option,
        });
        await expectComposerText(page, "/tdd suffix");
      });

      await test.step("stays anchored to the composer with sidebar open and follows Explorer close", async () => {
        await input.fill("/");
        await expect(
          autocompletePopover(page).getByText("/help", { exact: true }).first(),
        ).toBeVisible({ timeout: 30_000 });
        await expectMenuAnchoredToComposer(page);

        await ensureExplorerSidebar(page);
        const composerBefore = await page.getByTestId("message-input-root").boundingBox();
        expect(composerBefore).not.toBeNull();
        await ensureWorkspaceAgentPaneVisible(page);
        await expectMenuFollowsComposerMove(page, composerBefore!.x);
      });
    } finally {
      await session.cleanup();
    }
  });

  test("handles New Workspace autocomplete lifecycle across project selection, branch picker, and creation lock", async ({
    page,
  }) => {
    const gate = await installDaemonWebSocketGate(page);
    installCommandsTransformer(gate);

    await test.step("keeps New workspace off running-agent command list before a project is chosen", async () => {
      await page.goto("/new");
      await expectNewWorkspaceProjectSelected(page, "Choose project");
      await composerLocator(page).fill("/");
      const popover = autocompletePopover(page).first();
      await expect(popover).toContainText("Choose a project to see commands", { timeout: 30_000 });
      await expect(popover).not.toContainText("/clear");
      await expect(popover).not.toContainText("/exit");
      expect(getAgentCommandRequests(gate)).toEqual([]);
      await composerLocator(page).fill("");
    });

    const seeded = await seedWorkspace({ repoPrefix: "autocomplete-new-workspace-" });
    try {
      await test.step("shows autocomplete after branch picker and hides it while creating workspace", async () => {
        gate.holdNextClientRequest("workspace.create.request");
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

        await page.getByTestId("workspace-create-submit").click();
        await gate.waitForHeldClientRequest();
        await expect(input).not.toBeEditable({ timeout: 10_000 });
        await expect(popover).toHaveCount(0);
        gate.releaseHeldClientRequest();
      });
    } finally {
      await seeded.cleanup();
    }
  });

  test("shows loading until a slow command host responds", async ({ page }) => {
    const gate = await installDaemonWebSocketGate(page);
    installCommandsTransformer(gate, () => TEST_COMMANDS_REPLY);

    const session = await seedMockAgentWorkspace({
      repoPrefix: "autocomplete-slow-host-",
      title: "Autocomplete slow host",
    });
    try {
      gate.holdNextServerMessage("list_commands_response");
      await openAgentRoute(page, session);
      await expectWorkspaceTabVisible(page, session.agentId);
      const input = composerLocator(page);
      await expect(input).toBeEditable({ timeout: 30_000 });
      await input.fill("/");

      const popover = page.getByTestId("composer-autocomplete-popover");
      await expect(popover.getByTestId("composer-autocomplete-loading")).toBeVisible({
        timeout: 30_000,
      });
      await gate.waitForHeldServerMessage("list_commands_response");
      gate.releaseHeldServerMessage("list_commands_response");
      await expect(popover.getByText("/help", { exact: true }).first()).toBeVisible({
        timeout: 30_000,
      });
      await expect(popover.getByTestId("composer-autocomplete-loading")).toHaveCount(0);
    } finally {
      await session.cleanup();
    }
  });

  test("shows command autocomplete error, sends literal slash on Enter, and recovers on retry", async ({
    page,
  }) => {
    const gate = await installDaemonWebSocketGate(page);
    let reply: ListCommandsReply = {
      commands: [],
      error: "Timed out waiting for the agent session",
    };
    installCommandsTransformer(gate, () => reply);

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
      await expect(page.getByTestId("user-message").filter({ hasText: "/" })).toHaveCount(1);
      await expectWorkspaceTabVisible(page, session.agentId);

      await input.fill("/");
      await expect(errorRow).toBeVisible({ timeout: 30_000 });

      reply = TEST_COMMANDS_REPLY;
      gate.holdNextServerMessage("list_commands_response");
      await errorRow.getByRole("button", { name: "Retry" }).click();
      await expect(popover.getByTestId("composer-autocomplete-loading")).toBeVisible();
      await gate.waitForHeldServerMessage("list_commands_response");
      gate.releaseHeldServerMessage("list_commands_response");
      await expect(popover.getByText("/help", { exact: true }).first()).toBeVisible({
        timeout: 30_000,
      });
    } finally {
      await session.cleanup();
    }
  });

  test("stays visible after returning from app-wide routes", async ({ page }) => {
    const gate = await installDaemonWebSocketGate(page);
    installCommandsTransformer(gate);
    const serverId = getServerId();
    const sessions: MockAgentWorkspace[] = [];
    try {
      for (const suffix of ["a", "b", "c"]) {
        sessions.push(
          await seedMockAgentWorkspace({
            repoPrefix: `autocomplete-new-route-${suffix}-`,
            title: `Autocomplete new route ${suffix.toUpperCase()}`,
          }),
        );
      }
      const [first, second, third] = sessions;

      await openAgentRoute(page, first);
      await expectComposerVisible(page, { timeout: 30_000 });

      await page.getByTestId("sidebar-global-new-workspace").first().click();
      await page.waitForURL((url) => url.pathname === "/new", { timeout: 30_000 });
      await switchWorkspaceViaSidebar({ page, serverId, workspaceId: second.workspaceId });
      await expectComposerVisible(page, { timeout: 30_000 });
      await expectSingleCurrentWorkspaceDeckEntry(page, {
        expectedDeckEntryCount: 2,
        serverId,
        workspaceId: second.workspaceId,
      });

      await page.getByTestId("sidebar-settings").filter({ visible: true }).first().click();
      await expect(page).toHaveURL(/\/settings\/general$/, { timeout: 30_000 });
      await page.getByTestId("settings-back-to-workspace").click();
      await page.waitForURL((url) => url.pathname.includes("/workspace/"), { timeout: 30_000 });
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

      await page.getByTestId("sidebar-global-new-workspace").first().click();
      await page.waitForURL((url) => url.pathname === "/new", { timeout: 30_000 });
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
});

test.describe("touch autocomplete and fullscreen mention keys", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test("keeps mobile agent sidebar above autocomplete and treats fullscreen mention keys as draft edits", async ({
    page,
  }) => {
    const gate = await installDaemonWebSocketGate(page);
    installCommandsTransformer(gate);
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "composer-touch-autocomplete-",
      title: "Touch autocomplete and fullscreen mention keys",
    });
    try {
      await openAgentRoute(page, agent);
      await expectComposerEditable(page);
      const input = composerLocator(page);

      await test.step("mobile agent sidebar layers above autocomplete and restores popover on swipe close", async () => {
        await input.fill("/");
        const popover = page.getByTestId("composer-autocomplete-popover");
        await expect(popover.getByText("/help", { exact: true }).first()).toBeVisible({
          timeout: 30_000,
        });

        await openMobileAgentSidebar(page);
        await expectMobileAgentSidebarVisible(page);
        await expect(page.getByTestId("sidebar-close")).toHaveCount(0);
        await expect(popover).toHaveCount(0);

        await swipeTouchHorizontal(page, { startX: 280, endX: 20 });
        await expectMobileAgentSidebarHidden(page);
        await expect(popover.getByText("/help", { exact: true }).first()).toBeVisible();
      });

      await test.step("fullscreen mention and slash keys edit draft while inline keys complete files", async () => {
        const draft = "First line\nSecond line\n@README";
        await fillComposerDraft(page, draft);
        await expect(
          autocompletePopover(page).getByText("README.md", { exact: true }),
        ).toBeVisible();
        await enterComposerFullscreen(page);
        await expect(autocompletePopover(page)).toHaveCount(0);
        await selectComposerDraftRange(page, draft.length, draft.length);
        await input.press("ArrowUp");
        await expectCursorBeforeTail(page);
        await selectComposerDraftRange(page, draft.length, draft.length);
        await input.press("Enter");
        await expectComposerText(page, `${draft}\n`);

        await exitComposerFullscreen(page);
        await selectReadmeMention(page);
        const commandDraft = "/cl\nSecond line\nThird line";
        await fillComposerDraft(page, commandDraft);
        await selectComposerDraftRange(page, 2, 2);
        await input.press("ArrowRight");
        await expect(
          autocompletePopover(page).getByText("/clear", { exact: true }).first(),
        ).toBeVisible();
        await enterComposerFullscreen(page);
        await expect(autocompletePopover(page)).toHaveCount(0);
        await input.press("Enter");
        await expectComposerText(page, "/cl\n\nSecond line\nThird line");
      });
    } finally {
      await agent.cleanup();
    }
  });
});
