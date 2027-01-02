import type { TestInfo } from "@playwright/test";
import { expect, test, type Page } from "../support/fixtures";
import {
  openAgentChat,
  openAgentRoute,
  seedMockAgentWorkspace,
  type MockAgentWorkspace,
} from "../support/helpers/mock-agent";
import { waitForTimelineGeometryToSettle } from "../support/helpers/timeline-pagination";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import {
  expectReconnectingToastGone,
  expectReconnectingToastVisible,
} from "../support/helpers/workspace-ui";
import { trackPromptJumpRequests } from "../support/helpers/agent-timeline-gate";
import {
  composerLocator,
  fillComposerDraft,
  expectComposerText,
  expectComposerFocused,
} from "../support/helpers/composer";

import { openCommandCenter, closeCommandCenter } from "../support/helpers/command-center";
import { approveClientPluginsInUi } from "../support/helpers/plugin-execution-approval";
import {
  PROMPT_PLUGIN_ID,
  expectPromptsDrawnByPlugin,
  withPromptTimelinePlugin,
} from "../support/helpers/plugin-timeline";
import {
  closeChatFind,
  chatFindQuery,
  chatFindStatus,
  expectChatFindHighlight,
  expectChatFindHighlightBelowBar,
  expectChatFindHighlightUncovered,
  openChatFind,
} from "../support/helpers/chat-find";
import { clickNewChat } from "../support/helpers/launcher";
import { openAgentTab } from "../support/helpers/chat-outline";

const MAC_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

const FILLER = Array.from({ length: 400 }, (_, index) => `filler${index}`).join(" ");
const STREAMED_RESPONSE = [
  "First paragraph with alpha-needle and pair-needle inside.",
  "Second paragraph with beta-needle and pair-needle inside.",
  `Third paragraph ${FILLER}`,
].join("\n\n");

const RESPONSE =
  'İ😀hello **world**; hello *world*.\n\n[hello &amp; world](https://example.com/hidden-destination)\n\n```ts\nconst a = "a.b";\n```\n\n- first cell\n- second cell\n\nwrapped\nline';

// One message taller than the viewport, exercising navigation between distant
// matches inside the same rendered row.
const PARAGRAPH_PADDING = Array.from({ length: 40 }, (_, index) => `padding${index}`).join(" ");
const VIRTUALIZED_TURN_COUNT = 60;
const TALL_RESPONSE = Array.from({ length: 30 }, (_, index) => {
  if (index === 0) return `Opening paragraph with span-needle. ${PARAGRAPH_PADDING}`;
  if (index === 29) return `Closing paragraph with span-needle. ${PARAGRAPH_PADDING}`;
  return `Paragraph ${index}. ${PARAGRAPH_PADDING}`;
}).join("\n\n");

async function searchChat(page: Page, text: string) {
  await openChatFind(page);
  await chatFindQuery(page).fill(text);
}
async function nextMatch(page: Page) {
  await chatFindQuery(page).press("Enter");
}
async function previousMatch(page: Page) {
  await chatFindQuery(page).press("Shift+Enter");
}
async function expectFindStatus(page: Page, search: string, matches: string) {
  await chatFindQuery(page).fill(search);
  await expect(chatFindStatus(page)).toHaveText(matches, { timeout: 15_000 });
}
async function expectNextMatch(page: Page, matches: string, highlighted: string) {
  await nextMatch(page);
  await expect(chatFindStatus(page)).toHaveText(matches);
  await expectChatFindHighlight(page, highlighted);
}
async function expectChatKeyboardScroll(page: Page, key: "PageUp" | "PageDown") {
  // The scrolling surface has no accessible name; use its existing test id.
  const viewport = page.getByTestId("agent-chat-scroll");
  await waitForTimelineGeometryToSettle(page);
  const before = await viewport.evaluate((element) => element.scrollTop);
  await page.keyboard.press(key);
  const direction = key === "PageUp" ? -1 : 1;
  await expect
    .poll(
      async () => direction * ((await viewport.evaluate((element) => element.scrollTop)) - before),
    )
    .toBeGreaterThan(100);
}

test("keeps keyboard scrolling the chat after closing Find", async ({ page }, testInfo) => {
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "chat-find-scroll-focus-",
    title: "Chat Find keyboard scrolling",
    initialPrompt: "Render the response",
    featureValues: { mockAssistantResponse: TALL_RESPONSE },
  });
  try {
    await agent.client.waitForFinish(agent.agentId, 15_000);
    await openAgentRoute(page, agent);
    await expect(page.getByTestId("assistant-message").first()).toBeVisible();
    await searchChat(page, "Closing paragraph");
    await expectChatFindHighlight(page, "Closing paragraph");
    await waitForTimelineGeometryToSettle(page);
    await closeChatFind(page);
    await expectChatKeyboardScroll(page, "PageUp");
    await page.screenshot({ path: testInfo.outputPath("chat-after-find-page-up.png") });
    await expectChatKeyboardScroll(page, "PageDown");
    await searchChat(page, "Closing paragraph");
    await expectChatFindHighlight(page, "Closing paragraph");
    await waitForTimelineGeometryToSettle(page);
    await page.getByRole("button", { name: "Close Find", exact: true }).click();
    await expect(chatFindQuery(page)).toHaveCount(0);
    await expectChatKeyboardScroll(page, "PageUp");
  } finally {
    await agent.cleanup();
  }
});

test("loads older history through prompt navigation and finds repeated rendered Markdown", async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "chat-find-",
    title: "Chat Find",
    featureValues: { mockAssistantResponse: RESPONSE },
  });
  try {
    for (let index = 0; index < 45; index++) {
      await agent.client.sendAgentMessage(agent.agentId, `Prompt number ${index}`);
      await agent.client.waitForFinish(agent.agentId, 15_000);
    }
    const jumps = await trackPromptJumpRequests(page, agent.agentId);
    await openAgentRoute(page, agent);
    await expect(page.getByText("Prompt number 44", { exact: true })).toBeVisible();
    await expect(page.getByText("Prompt number 0", { exact: true })).toHaveCount(0);
    await searchChat(page, "hello world");
    await expectChatFindHighlight(page, "hello world");
    await expect(chatFindStatus(page)).toHaveText("1 of 90");
    await page.screenshot({ path: testInfo.outputPath("chat-find-highlight.png") });
    expect(jumps.requests()[0]).toMatchObject({ limit: 40, mergeWindow: true });
    await nextMatch(page);
    await expect(chatFindStatus(page)).toHaveText("2 of 90");
    await expectChatFindHighlight(page, "hello world");
    await previousMatch(page);
    await expect(chatFindStatus(page)).toHaveText("1 of 90");
    await chatFindQuery(page).fill("hello & world");
    await expectChatFindHighlight(page, "hello & world");
    await chatFindQuery(page).fill("a.b");
    await expectChatFindHighlight(page, "a.b");
    await chatFindQuery(page).fill("Prompt number 0");
    await expectChatFindHighlight(page, "Prompt number 0");
    await closeChatFind(page);
  } finally {
    await agent.cleanup();
  }
});

// The scope of the search is the whole chat, so the counter is the position across
// every message that holds a hit, and Next walks off the end of one into the next.
const ACROSS_PROMPT = "Find scope-needle in this chat";
const ACROSS_RESPONSE = "Reply with scope-needle here.\n\nAnd scope-needle again there.";

/** The test id of the message that holds the current match, so it can be watched crossing one. */
async function highlightedMessage(page: Page) {
  return page.evaluate(() => {
    const entry = Array.from(CSS.highlights.entries()).find(([name]) =>
      name.startsWith("paseo-chat-find-"),
    );
    const range = entry && Array.from(entry[1])[0];
    if (!(range instanceof Range)) return null;
    const message = range.startContainer.parentElement?.closest<HTMLElement>(
      '[data-testid="user-message"], [data-testid="plugin-prompt"], [data-testid="assistant-message"]',
    );
    return message?.dataset.testid ?? null;
  });
}
async function expectHighlightedMessage(page: Page, testId: string) {
  await expect.poll(() => highlightedMessage(page)).toBe(testId);
}

test("counts and steps through every match in the chat, not just the selected message", async ({
  page,
}, testInfo) => {
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "chat-find-across-",
    title: "Chat Find across messages",
    initialPrompt: ACROSS_PROMPT,
    featureValues: { mockAssistantResponse: ACROSS_RESPONSE },
  });
  try {
    await agent.client.waitForFinish(agent.agentId, 15_000);
    await openAgentRoute(page, agent);
    await expect(page.getByTestId("assistant-message").first()).toBeVisible();
    // One hit in the prompt and two in the reply: three across the chat.
    await searchChat(page, "scope-needle");
    await expect(chatFindStatus(page)).toHaveText("1 of 3");
    await expectChatFindHighlight(page, "scope-needle");
    await expectHighlightedMessage(page, "user-message");
    await page.screenshot({ path: testInfo.outputPath("chat-find-across-messages.png") });
    await expectNextMatch(page, "2 of 3", "scope-needle");
    await expectHighlightedMessage(page, "assistant-message");
    await expectNextMatch(page, "3 of 3", "scope-needle");
    await expectHighlightedMessage(page, "assistant-message");
    await page.screenshot({ path: testInfo.outputPath("chat-find-last-match.png") });
    await expectNextMatch(page, "1 of 3", "scope-needle");
    await expectHighlightedMessage(page, "user-message");
    await previousMatch(page);
    await expect(chatFindStatus(page)).toHaveText("3 of 3");
    await expectChatFindHighlight(page, "scope-needle");
    await expectHighlightedMessage(page, "assistant-message");
    await closeChatFind(page);
  } finally {
    await agent.cleanup();
  }
});

test("finds text in a prompt a timeline plugin draws", async ({ page }, testInfo) => {
  testInfo.setTimeout(120_000);
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "chat-find-plugin-prompt-",
    title: "Chat Find plugin prompt",
    initialPrompt: ACROSS_PROMPT,
    featureValues: { mockAssistantResponse: ACROSS_RESPONSE },
  });
  try {
    await agent.client.waitForFinish(agent.agentId, 15_000);
    await withPromptTimelinePlugin(async () => {
      await openAgentRoute(page, agent);
      await approveClientPluginsInUi(page, [PROMPT_PLUGIN_ID]);
      await expectPromptsDrawnByPlugin(page);
      await openChatFind(page);
      await chatFindQuery(page).fill("scope-needle");
      await expect(chatFindStatus(page)).toHaveText("1 of 3");
      await expectChatFindHighlight(page, "scope-needle");
      await expectHighlightedMessage(page, "plugin-prompt");
      await page.screenshot({ path: testInfo.outputPath("chat-find-plugin-prompt.png") });
      await expectNextMatch(page, "2 of 3", "scope-needle");
      await expectHighlightedMessage(page, "assistant-message");
      await closeChatFind(page);
    });
  } finally {
    await agent.cleanup();
  }
});

test("rejects invisible source matches and ignores a late reply after closing", async ({
  page,
}) => {
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "chat-find-cancel-",
    title: "Chat Find cancellation",
    initialPrompt: "Render the response",
    featureValues: { mockAssistantResponse: RESPONSE },
  });
  try {
    await agent.client.waitForFinish(agent.agentId, 15_000);
    const gate = await installDaemonWebSocketGate(page);
    await openAgentRoute(page, agent);
    await expect(page.getByTestId("assistant-message").first()).toBeVisible();
    await searchChat(page, "hidden-destination");
    await expect(chatFindStatus(page)).toHaveText("No matches");
    await chatFindQuery(page).fill("first cell second cell");
    await expect(chatFindStatus(page)).toHaveText("No matches");
    // A newline inside a paragraph is drawn as a line break, which is whitespace to Find.
    // The range's own text has no character for it.
    await chatFindQuery(page).fill("wrapped line");
    await expectChatFindHighlight(page, "wrappedline");
    await expect(chatFindStatus(page)).toHaveText("1 of 1");
    gate.holdNextServerMessage("agent.timeline.search.response");
    await chatFindQuery(page).fill("hello world");
    await expect(chatFindStatus(page)).toHaveText("Searching…");
    await gate.waitForHeldServerMessage("agent.timeline.search.response");
    await closeChatFind(page);
    gate.releaseHeldServerMessage("agent.timeline.search.response");
    await searchChat(page, "a.b");
    await expectChatFindHighlight(page, "a.b");
    await closeChatFind(page);
  } finally {
    await agent.cleanup();
  }
});

test("shows a disconnected search failure and recovers with Retry", async ({ page }) => {
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "chat-find-retry-",
    title: "Chat Find retry",
    initialPrompt: "Render the response",
    featureValues: { mockAssistantResponse: RESPONSE },
  });
  try {
    await agent.client.waitForFinish(agent.agentId, 15_000);
    const gate = await installDaemonWebSocketGate(page);
    await openAgentRoute(page, agent);
    await expect(page.getByTestId("assistant-message").first()).toBeVisible();
    await gate.drop();
    await expectReconnectingToastVisible(page);
    await searchChat(page, "hello world");
    await expect(chatFindStatus(page)).toHaveText("Failed");
    await expect(
      page.getByText("Could not search this chat. Check the host connection and retry.", {
        exact: true,
      }),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
    gate.restore();
    await expectReconnectingToastGone(page);
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await expectChatFindHighlight(page, "hello world");
  } finally {
    await agent.cleanup();
  }
});

interface StreamedReplyChat extends MockAgentWorkspace {
  /** Resolves once the streamed reply has finished arriving. */
  replyFinished(): Promise<void>;
}

/**
 * Opens the chat first, then streams a multi-block reply into it and waits for a
 * later block, so the block holding the early needles is no longer the growing row.
 */
async function openChatStreamingMultiBlockReply(page: Page): Promise<StreamedReplyChat> {
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "chat-find-live-blocks-",
    title: "Chat Find live blocks",
    featureValues: {
      mockStreamingAssistantResponse: STREAMED_RESPONSE,
      mockStreamingAssistantIntervalMs: 15,
    },
  });
  try {
    await openAgentRoute(page, agent);
    await agent.client.sendAgentMessage(agent.agentId, "Stream a multi block answer");
    await expect(page.getByText("beta-needle", { exact: false }).last()).toBeVisible({
      timeout: 30_000,
    });
    return {
      ...agent,
      replyFinished: async () => {
        await agent.client.waitForFinish(agent.agentId, 60_000);
      },
    };
  } catch (error) {
    await agent.cleanup();
    throw error;
  }
}

test("finds a hit in a message that streamed while the chat was open", async ({ page }) => {
  test.setTimeout(120_000);
  const chat = await openChatStreamingMultiBlockReply(page);
  try {
    await openChatFind(page);
    // The first-paragraph hit must remain searchable while the same message grows.
    await expectFindStatus(page, "alpha-needle", "1 of 1");
    await chat.replyFinished();
    await expectFindStatus(page, "beta-needle", "1 of 1");
    // One message, two paragraphs, one count across both.
    await expectFindStatus(page, "pair-needle", "1 of 2");
    await expectNextMatch(page, "2 of 2", "pair-needle");
    await closeChatFind(page);
  } finally {
    await chat.cleanup();
  }
});

/**
 * Opens a chat whose newest reply is a single message far taller than the viewport,
 * behind enough older turns that the oldest one is not hydrated yet.
 */
async function openChatWithVirtualizedTallMessage(page: Page): Promise<MockAgentWorkspace> {
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "chat-find-virtualized-",
    title: "Chat Find virtualized message",
    featureValues: { mockAssistantResponse: TALL_RESPONSE },
  });
  try {
    for (let index = 0; index < VIRTUALIZED_TURN_COUNT; index++) {
      await agent.client.sendAgentMessage(agent.agentId, `Prompt number ${index}`);
      await agent.client.waitForFinish(agent.agentId, 15_000);
    }
    await openAgentRoute(page, agent);
    await expect(
      page.getByText(`Prompt number ${VIRTUALIZED_TURN_COUNT - 1}`, { exact: true }),
    ).toBeVisible();
    await expect(page.getByText("Prompt number 0", { exact: true })).toHaveCount(0);
    return agent;
  } catch (error) {
    await agent.cleanup();
    throw error;
  }
}

// Find must count distant paragraphs in one source message as well as messages
// outside the mounted history window. Next must not skip a same-message hit.
test("counts every occurrence of a virtualized message and steps between them", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const chat = await openChatWithVirtualizedTallMessage(page);
  try {
    await openChatFind(page);
    await expectFindStatus(page, "span-needle", `1 of ${VIRTUALIZED_TURN_COUNT * 2}`);
    await expectChatFindHighlight(page, "span-needle");
    await expectNextMatch(page, `2 of ${VIRTUALIZED_TURN_COUNT * 2}`, "span-needle");
    await expectChatFindHighlightBelowBar(page);
    await closeChatFind(page);
  } finally {
    await chat.cleanup();
  }
});

test("finds text beyond the normal render cap and restores the cap when Find closes", async ({
  page,
}) => {
  const tail = "oversized-tail-needle";
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "chat-find-cap-",
    title: "Chat Find long message",
    initialPrompt: "Render a long response",
    // One paragraph, so the needle is past the render cap of the row that holds it.
    featureValues: { mockAssistantResponse: `${"background ".repeat(3100)}${tail}` },
  });
  try {
    await agent.client.waitForFinish(agent.agentId, 15_000);
    await openAgentRoute(page, agent);
    const message = page.getByTestId("assistant-message");
    await expect(message).toBeVisible();
    await expect(message).not.toContainText(tail);
    await searchChat(page, tail);
    await expectChatFindHighlight(page, tail);
    await closeChatFind(page);
    await expect(message).not.toContainText(tail);
    await expect(message.getByTestId("assistant-message-capped-notice")).toBeVisible();
  } finally {
    await agent.cleanup();
  }
});

test("shows a match below a long prompt's preview and collapses it again when Find closes", async ({
  page,
}) => {
  const tail = "prompt-tail-needle";
  const lines = Array.from({ length: 40 }, (_, index) => `Prompt line ${index}.`);
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "chat-find-preview-",
    title: "Chat Find long prompt",
    initialPrompt: [...lines, tail].join("\n"),
    featureValues: { mockAssistantResponse: "Read it." },
  });
  try {
    await agent.client.waitForFinish(agent.agentId, 15_000);
    await openAgentRoute(page, agent);
    const collapsed = page.getByRole("button", { name: "Show more", exact: true });
    await expect(collapsed).toBeVisible();
    await searchChat(page, tail);
    await expectChatFindHighlight(page, tail);
    await expectChatFindHighlightUncovered(page);
    await closeChatFind(page);
    await expect(collapsed).toBeVisible();
  } finally {
    await agent.cleanup();
  }
});

/** Find is deep inside a huge prompt it holds open, with enough chat below to scroll into. */
async function withMatchDeepInHugePrompt(
  page: Page,
  run: (agent: MockAgentWorkspace) => Promise<void>,
) {
  const match = "prompt-middle-needle";
  const lines = Array.from({ length: 1300 }, (_, index) => `Prompt line ${index}.`);
  lines[650] = match;
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "chat-find-huge-prompt-",
    title: "Chat Find huge prompt",
    initialPrompt: lines.join("\n"),
    featureValues: {
      // Tall enough that the chat still scrolls past where the prompt was held open.
      mockAssistantResponse: Array.from({ length: 30 }, (_, index) => `Reply ${index}.`).join(
        "\n\n",
      ),
    },
  });
  try {
    await agent.client.waitForFinish(agent.agentId, 15_000);
    for (const followUp of ["Second turn", "Third turn"]) {
      await agent.client.sendAgentMessage(agent.agentId, followUp);
      await agent.client.waitForFinish(agent.agentId, 15_000);
    }
    await openAgentRoute(page, agent);
    await searchChat(page, match);
    await expectChatFindHighlight(page, match);
    await expectChatFindHighlightUncovered(page);
    await run(agent);
  } finally {
    await agent.cleanup();
  }
}

function collapsedPrompt(page: Page) {
  return page.getByRole("button", { name: "Show more", exact: true });
}

test("stays with a huge prompt when Find lets go of it from deep inside", async ({ page }) => {
  await withMatchDeepInHugePrompt(page, async () => {
    await closeChatFind(page);
    await expect(collapsedPrompt(page)).toBeInViewport();
  });
});

test("stays with a huge prompt when the reader leaves the tab Find is in and returns", async ({
  page,
}) => {
  await withMatchDeepInHugePrompt(page, async (agent) => {
    await clickNewChat(page);
    await expect(chatFindQuery(page)).toHaveCount(0);
    await openAgentTab(page, agent.agentId);
    await expect(collapsedPrompt(page)).toBeInViewport();
  });
});

async function withFindComposer(page: Page, run: () => Promise<void>) {
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "chat-find-composer-",
    title: "Chat Find from composer",
    initialPrompt: "Render the response",
    featureValues: { mockAssistantResponse: RESPONSE },
  });
  try {
    await agent.client.waitForFinish(agent.agentId, 15_000);
    await openAgentChat(page, agent);
    await run();
  } finally {
    await agent.cleanup();
  }
}

async function findFromComposer(page: Page, shortcut: string, testInfo: TestInfo) {
  await searchFromComposerWithoutLosingDraft(page, shortcut);
  await refocusFindAndReplaceQuery(page, shortcut);
  await page.screenshot({ path: testInfo.outputPath("find-from-composer.png") });
  await closeChatFind(page);
  await expectCommandCenterOwnsFindShortcut(page, shortcut);
  await fillComposerDraft(page, "Draft after closing Find");
  await expectComposerText(page, "Draft after closing Find");
}

async function expectControlFStaysInComposer(page: Page) {
  // Control+F moves the caret forward on macOS, so chat Find must leave it alone.
  await fillComposerDraft(page, "Keep this draft");
  await expectComposerFocused(page);
  await recordComposerKeydown(page);
  await page.keyboard.press("Control+f");
  await expect
    .poll(() => recordedComposerFindKeydown(page))
    .toEqual([{ key: "f", defaultPrevented: false }]);
  await expect(chatFindQuery(page)).toHaveCount(0);
  await expectComposerFocused(page);
  await expectComposerText(page, "Keep this draft");
}

test("opens and refocuses Find with Control+f from the composer on Linux", async ({
  page,
}, testInfo) => {
  // Chromium retains the host navigator.platform even when its user agent is overridden.
  const session = await page.context().newCDPSession(page);
  await session.send("Emulation.setUserAgentOverride", {
    userAgent:
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
    platform: "Linux x86_64",
  });
  await withFindComposer(page, () => findFromComposer(page, "Control+f", testInfo));
});

test.describe("macOS", () => {
  test.use({ userAgent: MAC_USER_AGENT });

  test("keeps Control+f in the composer and opens Find with Meta+f", async ({ page }, testInfo) => {
    await withFindComposer(page, async () => {
      await expectControlFStaysInComposer(page);
      await findFromComposer(page, "Meta+f", testInfo);
    });
  });
});

interface RecordedKeydown {
  key: string;
  defaultPrevented: boolean;
}

/**
 * Chat Find listens on `document` in the capture phase, so the composer only ever
 * sees a Find keystroke after Find decided about it. That makes `defaultPrevented`
 * on the composer the evidence of who owns the key.
 */
async function recordComposerKeydown(page: Page) {
  await composerLocator(page).evaluate((element) => {
    const store = window as unknown as { __findKeydown: RecordedKeydown[] };
    store.__findKeydown = [];
    element.addEventListener("keydown", (event) => {
      store.__findKeydown.push({
        key: (event as KeyboardEvent).key,
        defaultPrevented: event.defaultPrevented,
      });
    });
  });
}

async function recordedComposerFindKeydown(page: Page): Promise<RecordedKeydown[]> {
  const recorded = await page.evaluate(
    () => (window as unknown as { __findKeydown: RecordedKeydown[] }).__findKeydown,
  );
  return recorded.filter((entry) => entry.key.toLowerCase() === "f");
}

async function openFindFromComposer(page: Page, shortcut: string) {
  await page.keyboard.press(shortcut);
  await expect(chatFindQuery(page)).toBeFocused();
}

async function searchFromComposerWithoutLosingDraft(page: Page, shortcut: string) {
  await fillComposerDraft(page, "Keep this draft");
  await expectComposerFocused(page);
  await openFindFromComposer(page, shortcut);
  await expectComposerText(page, "Keep this draft");
  await chatFindQuery(page).fill("hello world");
  await expectChatFindHighlight(page, "hello world");
}

async function refocusFindAndReplaceQuery(page: Page, shortcut: string) {
  await composerLocator(page).click();
  await expectComposerFocused(page);
  await openFindFromComposer(page, shortcut);
  await expect(chatFindQuery(page)).toHaveValue("hello world");
  await expectComposerText(page, "Keep this draft");
  await page.keyboard.type("a.b");
  await expect(chatFindQuery(page)).toHaveValue("a.b");
  await expectChatFindHighlight(page, "a.b");
  await typeInTheSameTaskAsShortcut(page, shortcut, "x");
  await page.keyboard.type(".y");
  await expect(chatFindQuery(page)).toHaveValue("x.y");
}

/**
 * A fast typist's first key can land before the browser runs any timer queued
 * by the shortcut. Pressing the shortcut and typing in one task makes that
 * ordering certain instead of left to CI speed.
 */
async function typeInTheSameTaskAsShortcut(page: Page, shortcut: string, text: string) {
  await composerLocator(page).click();
  await expectComposerFocused(page);
  await composerLocator(page).evaluate(
    (element, { metaKey, typed }) => {
      element.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "f",
          metaKey,
          ctrlKey: !metaKey,
          bubbles: true,
          cancelable: true,
        }),
      );
      document.execCommand("insertText", false, typed);
    },
    { metaKey: shortcut.startsWith("Meta"), typed: text },
  );
  await expect(chatFindQuery(page)).toBeFocused();
}

async function expectCommandCenterOwnsFindShortcut(page: Page, shortcut: string) {
  await openCommandCenter(page);
  await page.keyboard.press(shortcut);
  await expect(page.getByTestId("command-center-panel")).toBeVisible();
  await expect(chatFindQuery(page)).toHaveCount(0);
  await closeCommandCenter(page);
}
