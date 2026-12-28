import { test } from "../support/fixtures";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import { openAgentChat } from "../support/helpers/mock-agent";
import {
  expectTimelinePresentationUnchanged,
  expectTimelinePromptNotMounted,
  expectTimelinePromptVisible,
  rememberTimelinePresentation,
  scrollTimelinePromptIntoView,
  scrollTimelineUntilOlderHistoryIsReachable,
  seedLongMockAgentTimeline,
} from "../support/helpers/timeline-pagination";
import {
  answerFreshnessCheck,
  commitTimelineTurnsWhileDisconnected,
  disconnectViewedTimeline,
  expectCleanLoadingSurfaces,
  expectEmptyChatSynced,
  expectPromptAndWholeReply,
  expectResumeAnsweredWithoutFetch,
  expectResumeOverflowFallsBackToOneTail,
  hideTabAndReturn,
  rememberTimelineRequestCounts,
  releaseHeldCatchUp,
  reloadFromSavedCopy,
  reloadWithLiveRowsFirst,
  restoreUnchangedViewedTimeline,
  restoreViewedTimelineHoldingCatchUp,
  restoreViewedTimelineWithHeldResponse,
  restoreViewedTimelineWithLiveRowsFirst,
  reopenWithFreshnessCheckUnanswered,
  reopenWithTimelineTailUnanswered,
  seedStreamingReplyAgent,
  sendPromptWhileDisconnected,
  stopStreamingReply,
  waitForResumeAnswer,
  reopenAppWatchingForUpdatingToast,
  watchColdAndReloadLoadingSurfaces,
  watchForUpdatingToast,
  watchReplyStart,
} from "../support/helpers/timeline-resume";
import { waitForDisplayOnlyTimelineCache } from "../support/helpers/replica-cache-storage";

test.describe("Agent timeline resume", () => {
  test("a long disconnected run lands as one latest-tail update", async ({ page }) => {
    test.setTimeout(120_000);
    const gate = await installDaemonWebSocketGate(page);
    const agent = await seedLongMockAgentTimeline({ turns: 3 });
    try {
      await openAgentChat(page, agent);
      await expectTimelinePromptVisible(page, agent.newestPrompt);
      const requests = rememberTimelineRequestCounts(gate);
      await disconnectViewedTimeline(page, gate);
      const background = await commitTimelineTurnsWhileDisconnected(agent, 24);
      await restoreViewedTimelineWithHeldResponse(page, gate);

      await expectTimelinePromptVisible(page, background.newestPrompt);
      await expectTimelinePromptNotMounted(page, background.firstPrompt);
      expectResumeOverflowFallsBackToOneTail(gate, requests);
      await scrollTimelineUntilOlderHistoryIsReachable(page, background.firstPrompt);
    } finally {
      gate.restore();
      await agent.cleanup();
    }
  });

  test("returning to an unchanged chat shows no update and leaves it untouched", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const gate = await installDaemonWebSocketGate(page);
    const agent = await seedLongMockAgentTimeline({ turns: 30 });
    try {
      await openAgentChat(page, agent);
      await expectTimelinePromptVisible(page, agent.newestPrompt);
      await scrollTimelinePromptIntoView(page, agent.initialTailAnchorPrompt);
      const presentation = await rememberTimelinePresentation(page, agent.initialTailAnchorPrompt);

      await test.step("back from the background", async () => {
        const requests = rememberTimelineRequestCounts(gate);
        const expectNoUpdatingToast = await watchForUpdatingToast(page);

        await hideTabAndReturn(page);
        await waitForResumeAnswer(gate, requests);

        await expectNoUpdatingToast();
        await expectTimelinePresentationUnchanged(page, presentation);
        expectResumeAnsweredWithoutFetch(gate, requests);
      });

      await test.step("back from a dropped connection", async () => {
        const requests = rememberTimelineRequestCounts(gate);
        const expectNoUpdatingToast = await watchForUpdatingToast(page);

        await disconnectViewedTimeline(page, gate);
        await restoreUnchangedViewedTimeline(page, gate);

        await expectNoUpdatingToast();
        await expectTimelinePresentationUnchanged(page, presentation);
        expectResumeAnsweredWithoutFetch(gate, requests);
      });

      await test.step("back from reopening the app", async () => {
        const requests = rememberTimelineRequestCounts(gate);

        const expectNoUpdatingToast = await reopenAppWatchingForUpdatingToast(page);
        await waitForResumeAnswer(gate, requests);
        await expectTimelinePromptVisible(page, agent.newestPrompt);

        await expectNoUpdatingToast();
        expectResumeAnsweredWithoutFetch(gate, requests);
      });
    } finally {
      gate.restore();
      await agent.cleanup();
    }
  });

  test("opening cached history reports an unanswered check until the daemon answers", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const gate = await installDaemonWebSocketGate(page);
    const agent = await seedLongMockAgentTimeline({ turns: 3 });
    try {
      await openAgentChat(page, agent);
      await expectTimelinePromptVisible(page, agent.newestPrompt);
      const requests = rememberTimelineRequestCounts(gate);

      await reopenWithFreshnessCheckUnanswered(page, gate, agent);
      await answerFreshnessCheck(page, gate);

      expectResumeAnsweredWithoutFetch(gate, requests);
    } finally {
      gate.restore();
      await agent.cleanup();
    }
  });

  test("returning to a changed chat reports the update and shows the new messages", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const gate = await installDaemonWebSocketGate(page);
    const agent = await seedLongMockAgentTimeline({ turns: 3 });
    try {
      await openAgentChat(page, agent);
      await expectTimelinePromptVisible(page, agent.newestPrompt);
      const presentation = await rememberTimelinePresentation(page, agent.newestPrompt);

      await disconnectViewedTimeline(page, gate);
      const background = await commitTimelineTurnsWhileDisconnected(agent, 1);
      await restoreViewedTimelineHoldingCatchUp(page, gate);

      await expectTimelinePresentationUnchanged(page, presentation);
      await releaseHeldCatchUp(page, gate);
      await expectTimelinePromptVisible(page, background.newestPrompt);
    } finally {
      gate.restore();
      await agent.cleanup();
    }
  });

  test("an empty chat that reconnects mid-reply keeps the prompt and the whole reply", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const gate = await installDaemonWebSocketGate(page);
    const agent = await seedStreamingReplyAgent();
    try {
      await openAgentChat(page, agent);
      await expectEmptyChatSynced(page, gate);
      await disconnectViewedTimeline(page, gate);
      await sendPromptWhileDisconnected(agent);
      await restoreViewedTimelineWithLiveRowsFirst(gate);
      const reply = await stopStreamingReply(agent);
      await expectPromptAndWholeReply(page, agent, reply);

      await page.reload();
      await expectPromptAndWholeReply(page, agent, reply);
    } finally {
      gate.restore();
      await agent.cleanup();
    }
  });

  test("a chat reloaded mid-reply keeps the whole reply on screen and in its saved copy", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const gate = await installDaemonWebSocketGate(page);
    const agent = await seedStreamingReplyAgent();
    try {
      await openAgentChat(page, agent);
      await expectEmptyChatSynced(page, gate);
      await watchReplyStart(page, agent);
      await reloadWithLiveRowsFirst(page, gate, agent);
      const reply = await stopStreamingReply(agent);
      await expectPromptAndWholeReply(page, agent, reply);

      await reloadFromSavedCopy(page, gate, agent, reply);
      await expectPromptAndWholeReply(page, agent, reply);
    } finally {
      gate.restore();
      await agent.cleanup();
    }
  });

  test("cold opens and display-only cache reloads keep loading steady and reserve Updating messages for slow replies", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const gate = await installDaemonWebSocketGate(page);
    const agent = await seedLongMockAgentTimeline({ turns: 30 });
    try {
      await watchColdAndReloadLoadingSurfaces(page);

      await test.step("cold open fetches one tail without showing a premature toast", async () => {
        const requests = rememberTimelineRequestCounts(gate, agent.agentId);
        await openAgentChat(page, agent);
        await expectTimelinePromptVisible(page, agent.newestPrompt);
        await expectCleanLoadingSurfaces(page, gate, requests);
      });

      await test.step("display-only cached reload shows Updating messages until the overdue tail arrives", async () => {
        // More rows than the cache stores for one chat, so it keeps a tail without coverage.
        await agent.client.sendAgentMessage(
          agent.agentId,
          "Emit 205 assistant messages before synthetic user message.",
        );
        await agent.client.waitForFinish(agent.agentId, 15_000);
        const newestReply = "Synthetic pre-echo message 205";
        await expectTimelinePromptVisible(page, newestReply);
        await waitForDisplayOnlyTimelineCache(page, {
          agentId: agent.agentId,
          newestText: newestReply,
        });

        const requests = rememberTimelineRequestCounts(gate, agent.agentId);
        await reopenWithTimelineTailUnanswered({ page, gate, agentId: agent.agentId });
        await expectTimelinePromptVisible(page, newestReply);
        gate.releaseHeldTimelineResponses();
        await expectCleanLoadingSurfaces(page, gate, requests);
      });
    } finally {
      gate.restore();
      await agent.cleanup();
    }
  });
});
