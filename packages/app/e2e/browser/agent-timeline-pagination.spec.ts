import { expect, test } from "../support/fixtures";
import { chatOutlineRail, expectChatOutlinePrompts } from "../support/helpers/chat-outline";
import { openAgentChat, openAgentRoute } from "../support/helpers/mock-agent";
import {
  withSpokenTimeline,
  captureSpokenTimeline,
  clickLoadEarlierHistory,
  clickRetryOlderHistory,
  expectCompleteTurnSummary,
  expectLoadEarlierVisible,
  expectPartialTurnSummary,
  expectRetryOlderHistoryVisible,
  expectTurnSummaryExpanded,
  expectTurnSummaryPositionPreserved,
  reloadSpokenTimeline,
  expectSpokenTimelinePrompt,
  sendSpokenTimelinePrompt,
  expectStableHistoryStartGutter,
  expectTimelineAtHistoryStart,
  expectTimelinePromptCentered,
  expectTimelinePromptLandedBelowTop,
  expectTimelinePromptNotMounted,
  expectTimelinePromptPositionPreserved,
  expectTimelinePromptVisible,
  holdBootstrapTimelinePage,
  holdDaemonHydration,
  holdOlderHistoryPages,
  makeLoadedTimelineFitViewport,
  openTurnSummary,
  rememberTurnSummaryPosition,
  rememberTimelineViewport,
  rememberTimelinePromptPosition,
  reloadAgentTimelineFromPersistedReplica,
  scrollTimelineUntilOlderHistoryIsReachable,
  scrollTimelineToOldestLoadedEdge,
  scrollTimelineToNewestLoadedEdge,
  seedLongMockAgentTimeline,
  seedSplitOversizedTurnTimeline,
  scrollThroughOlderHistoryPages,
  seedRealisticOlderTimeline,
  sendLiveTurnBeforeHydration,
  expectTimelineViewportAnchoredAfterPrepend,
  expectToolCallGroupPositionPreserved,
  rememberToolCallGroupPosition,
  seedItemPagedToolGroupTimeline,
  useChatDisplay,
  userNavigatesTimelineToHistoryStartWithKeyboard,
  userScrollsTimelineToHistoryStart,
} from "../support/helpers/timeline-pagination";

test.describe("Agent timeline pagination", () => {
  test("shows spoken words without voice instructions in history, live updates and after reload", async ({
    page,
  }, testInfo) => {
    const historyText = "Please check the voice history.";
    const liveText = "Now check the live voice message.";
    await withSpokenTimeline(historyText, async (agent) => {
      await openAgentChat(page, agent);
      await expectSpokenTimelinePrompt(page, historyText);
      await sendSpokenTimelinePrompt(agent, liveText);
      await expectSpokenTimelinePrompt(page, liveText);
      await captureSpokenTimeline(page, testInfo, "desktop");
      await reloadSpokenTimeline(page);
      await expectSpokenTimelinePrompt(page, liveText);
      await captureSpokenTimeline(page, testInfo, "compact");
      await expectSpokenTimelinePrompt(page, liveText);
    });
  });

  test("keeps the history-start gutter and visible position stable through the final page", async ({
    page,
  }) => {
    const agent = await seedLongMockAgentTimeline({ turns: 40 });
    try {
      const history = await holdOlderHistoryPages(page, agent);
      await openAgentChat(page, agent);
      await expectStableHistoryStartGutter(page);

      await userScrollsTimelineToHistoryStart(page);
      await history.expectRequestedPages(1);
      await expectStableHistoryStartGutter(page);
      const viewport = await rememberTimelineViewport(page);

      history.releasePage(1);
      await expectTimelineViewportAnchoredAfterPrepend(page, viewport);
      await history.expectSettledWithRequestedPages(1);
      await expectStableHistoryStartGutter(page);
    } finally {
      await agent.cleanup();
    }
  });

  test("loads one page each time the user returns to history start", async ({ page }) => {
    test.setTimeout(120_000);
    const agent = await seedLongMockAgentTimeline({ turns: 80 });
    try {
      const history = await holdOlderHistoryPages(page, agent);
      await openAgentChat(page, agent);
      await expectTimelinePromptVisible(page, agent.newestPrompt);
      await expectTimelinePromptCentered(page, agent.newestPrompt);
      await expectTimelinePromptNotMounted(page, agent.oldestPrompt);
      await expectTimelinePromptNotMounted(page, agent.initialTailOldestPrompt);

      await userScrollsTimelineToHistoryStart(page);
      await expectTimelinePromptVisible(page, agent.initialTailOldestPrompt);
      await history.expectRequestedPages(1);
      const viewport = await rememberTimelineViewport(page);
      history.releasePage(1);
      await expectTimelineViewportAnchoredAfterPrepend(page, viewport);
      await history.expectSettledWithRequestedPages(1);

      await userScrollsTimelineToHistoryStart(page);
      await expectTimelinePromptCentered(page, agent.firstOlderPagePrompt);
      await history.expectRequestedPages(2);
    } finally {
      await agent.cleanup();
    }
  });

  // Hosts paged by items can end a page inside a tool run. The older page extends the group
  // the reader is on, which changes the row hosting it; the reader must stay with that group
  // rather than land at history start and drain every older page.
  test("keeps the reading position when an older item page extends the tool-call group being read", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await useChatDisplay(page, "collapseToolCalls");
    const agent = await seedItemPagedToolGroupTimeline();
    try {
      const history = await holdOlderHistoryPages(page, agent, { itemPagedHost: true });
      await openAgentChat(page, agent);
      await expectTimelinePromptVisible(page, agent.newestPrompt);

      await userScrollsTimelineToHistoryStart(page);
      await history.expectRequestedPages(1);
      const reading = await rememberToolCallGroupPosition(page, agent.loadedCommands);

      history.releasePage(1);
      await expectToolCallGroupPositionPreserved(page, agent.totalCommands, reading);
      await history.expectSettledWithRequestedPages(1);
    } finally {
      await agent.cleanup();
    }
  });

  test("loads older history when the user navigates to history start with the keyboard", async ({
    page,
  }) => {
    const agent = await seedLongMockAgentTimeline({ turns: 40 });
    try {
      const history = await holdOlderHistoryPages(page, agent);
      await openAgentChat(page, agent);

      await userNavigatesTimelineToHistoryStartWithKeyboard(page);
      await history.expectRequestedPages(1);
    } finally {
      await agent.cleanup();
    }
  });

  test("does not repeat an assistant block that spans older history pages", async ({ page }) => {
    test.setTimeout(120_000);
    const agent = await seedRealisticOlderTimeline();
    try {
      const history = await holdOlderHistoryPages(page, agent);
      await openAgentChat(page, agent);
      await expectTimelinePromptVisible(page, agent.newestPrompt);

      await scrollThroughOlderHistoryPages(page, 3, history);
      history.expectNoRepeatedEntries();
    } finally {
      await agent.cleanup();
    }
  });

  test("keeps visible history anchored when live output grows during a prepend", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const agent = await seedLongMockAgentTimeline({ turns: 80 });
    try {
      const history = await holdOlderHistoryPages(page, agent);
      await openAgentChat(page, agent);
      await userScrollsTimelineToHistoryStart(page);
      await history.expectRequestedPages(1);
      const position = await rememberTimelinePromptPosition(page, agent.initialTailOldestPrompt);

      await agent.client.sendAgentMessage(
        agent.agentId,
        "timeline live during held older page: emit 20 coalesced agent stream updates",
      );
      await agent.client.waitForFinish(agent.agentId, 15_000);
      history.releasePage(1);

      await expectTimelinePromptPositionPreserved(page, position);
    } finally {
      await agent.cleanup();
    }
  });

  test("finishes loading an older page while live output continues", async ({ page }) => {
    test.setTimeout(120_000);
    // The live turn streams for thirty minutes, so it is still running at every assertion.
    const agent = await seedLongMockAgentTimeline({ turns: 40, liveTurns: "thirty-minute-stream" });
    try {
      const history = await holdOlderHistoryPages(page, agent);
      await openAgentChat(page, agent);
      await userScrollsTimelineToHistoryStart(page);
      await history.expectRequestedPages(1);

      await agent.client.sendAgentMessage(agent.agentId, "keep streaming while history settles");
      await agent.client.waitForAgentUpsert(
        agent.agentId,
        (snapshot) => snapshot.status === "running",
      );
      const timeline = page.locator('[data-testid="agent-chat-scroll"]:visible').first();
      await expect(timeline.getByText("walking through").first()).toBeAttached();
      history.releasePage(1);

      await expect(timeline.getByText(agent.newestOlderPagePrompt, { exact: true })).toBeAttached();
      await expect(page.getByTestId("load-older-history-spinner")).toBeHidden({ timeout: 5_000 });
      const running = await agent.client.fetchAgents({ scope: "active" });
      expect(running.entries.find((entry) => entry.agent.id === agent.agentId)?.agent.status).toBe(
        "running",
      );
    } finally {
      await agent.cleanup();
    }
  });

  test("keeps loading while older pages still leave history start exposed", async ({ page }) => {
    test.setTimeout(120_000);
    const agent = await seedLongMockAgentTimeline({ turns: 80 });
    try {
      await makeLoadedTimelineFitViewport(page);
      const history = await holdOlderHistoryPages(page, agent);
      // The chat stays covered until its history fills the viewport.
      await openAgentRoute(page, agent);
      await scrollTimelineToOldestLoadedEdge(page);
      await history.expectRequestedPages(1);
      await expect(page.getByTestId("load-older-history-spinner")).toBeVisible();

      history.releasePage(1);
      await history.expectRequestedPages(2);
      await expectTimelineAtHistoryStart(page);
      await expect(page.getByTestId("load-older-history-spinner")).toBeVisible();
    } finally {
      await agent.cleanup();
    }
  });

  test("keeps complete loaded history reachable after reload", async ({ page }) => {
    test.setTimeout(180_000);
    // Two rows a turn: more than the replica cache stores for one chat.
    const agent = await seedLongMockAgentTimeline({ turns: 105 });
    try {
      await openAgentChat(page, agent);
      await scrollTimelineUntilOlderHistoryIsReachable(page, agent.oldestPrompt);
      await expectTimelinePromptVisible(page, agent.oldestPrompt);

      const hydration = await holdDaemonHydration(page);
      await reloadAgentTimelineFromPersistedReplica(page, agent);
      hydration.release();
      await scrollTimelineUntilOlderHistoryIsReachable(page, agent.oldestPrompt);

      await expectTimelinePromptVisible(page, agent.oldestPrompt);
    } finally {
      await agent.cleanup();
    }
  });

  test("preserves a live row received before replica hydration", async ({ page }) => {
    test.setTimeout(180_000);
    // Two rows a turn: more than the replica cache stores for one chat.
    const agent = await seedLongMockAgentTimeline({ turns: 105 });
    try {
      await openAgentChat(page, agent);
      await scrollTimelineUntilOlderHistoryIsReachable(page, agent.oldestPrompt);

      const hydration = await holdBootstrapTimelinePage(page, agent);
      await reloadAgentTimelineFromPersistedReplica(page, agent);
      await hydration.waitForDelayedResponse();
      const livePrompt = await sendLiveTurnBeforeHydration(agent);
      await expectTimelinePromptVisible(page, livePrompt);

      hydration.release();
      await hydration.waitForDelayedCatchUp();
      await expectTimelinePromptVisible(page, livePrompt);
      hydration.releaseCatchUp();
      await scrollTimelineUntilOlderHistoryIsReachable(page, agent.oldestPrompt);
      await expectTimelinePromptVisible(page, agent.oldestPrompt);
      await scrollTimelineToNewestLoadedEdge(page);
      await expectTimelinePromptVisible(page, livePrompt);
    } finally {
      await agent.cleanup();
    }
  });

  test("stops auto-loading a folded split turn, recovers via Load earlier and Retry, preserves disclosure, and supports prompt jump", async ({
    page,
  }) => {
    test.setTimeout(180_000);
    await useChatDisplay(page, "collapseTurns");
    await page.setViewportSize({ width: 1440, height: 900 });
    const agent = await seedSplitOversizedTurnTimeline();
    try {
      const history = await holdOlderHistoryPages(page, agent, { itemPagedHost: true });

      await test.step("open stops auto-loading on the cut turn and renders partial summary + Load earlier", async () => {
        await openAgentChat(page, agent);
        await expectLoadEarlierVisible(page);
        await expectPartialTurnSummary(page, agent.initialLoadedCommands);
        await expectTimelinePromptNotMounted(page, agent.oversizedTurnPrompt);
        await history.expectSettledWithRequestedPages(0);
      });

      await test.step("opening the partial turn stays expanded across a failed Load earlier and Retry", async () => {
        await openTurnSummary(page);
        await expectLoadEarlierVisible(page);
        const summaryBeforeRetry = await rememberTurnSummaryPosition(page);

        // Fail the next manual load and verify Retry recovery without losing disclosure.
        history.failPage(1);
        await clickLoadEarlierHistory(page);
        await history.expectRequestedPages(1);
        await expectRetryOlderHistoryVisible(page);
        await expectTurnSummaryExpanded(page);

        await clickRetryOlderHistory(page);
        await history.expectRequestedPages(2);
        history.releasePage(2);
        await history.expectSettledWithRequestedPages(2);
        await expectTurnSummaryPositionPreserved(page, summaryBeforeRetry);
        await expectPartialTurnSummary(page, agent.afterFirstManualLoadCommands);
        await expectTurnSummaryExpanded(page);
        await expectLoadEarlierVisible(page);
      });

      await test.step("Load earlier completes the split turn, removes Partial, anchors scroll, and keeps disclosure open", async () => {
        const summaryBeforeComplete = await rememberTurnSummaryPosition(page);
        await clickLoadEarlierHistory(page);
        await history.expectRequestedPages(3);

        history.releasePage(3);
        await history.expectSettledWithRequestedPages(3);
        await expectTurnSummaryPositionPreserved(page, summaryBeforeComplete);
        await expectCompleteTurnSummary(page, agent.totalCommands);
        await expectTurnSummaryExpanded(page);

        await scrollTimelineToOldestLoadedEdge(page);
        await expectTimelinePromptVisible(page, agent.oversizedTurnPrompt);
      });

      await test.step("jumping to the oldest prompt via Chat outline lands cleanly", async () => {
        const rail = chatOutlineRail(page);
        await expectChatOutlinePrompts(page, 7);
        await rail.getByRole("tab").first().click();
        await expectTimelinePromptLandedBelowTop(page, agent.oldestPrompt);
      });
    } finally {
      await agent.cleanup();
    }
  });
});
