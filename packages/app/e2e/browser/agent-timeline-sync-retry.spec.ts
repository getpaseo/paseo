import { expect, test } from "../support/fixtures";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import { openAgentRoute } from "../support/helpers/mock-agent";
import {
  expectTimelinePromptVisible,
  openAgentTimeline,
  seedLongMockAgentTimeline,
} from "../support/helpers/timeline-pagination";
import {
  commitTimelineTurnsWhileDisconnected,
  disconnectViewedTimeline,
  restoreViewedTimelineWithHeldResponse,
} from "../support/helpers/timeline-resume";

test.describe("Agent timeline sync retry", () => {
  test("a refused catch-up offers a retry that reports pending, failure, and recovery", async ({
    page,
  }, testInfo) => {
    test.setTimeout(120_000);
    const gate = await installDaemonWebSocketGate(page);
    const agent = await seedLongMockAgentTimeline({ turns: 2 });
    try {
      gate.holdNextClientRequest("clear_agent_attention");
      await openAgentTimeline(page, agent);
      await expectTimelinePromptVisible(page, agent.newestPrompt);
      await gate.waitForHeldClientRequest();

      gate.failTimelineResponses(agent.agentId);
      await disconnectViewedTimeline(page, gate);
      await commitTimelineTurnsWhileDisconnected(agent, 1);
      await restoreViewedTimelineWithHeldResponse(page, gate);

      const callout = page.getByTestId("agent-timeline-sync-error");
      const retry = page.getByTestId("agent-timeline-sync-retry");
      await expect(callout).toBeVisible({ timeout: 30_000 });
      await expect(retry).toBeEnabled();
      await page.screenshot({ path: testInfo.outputPath("1-sync-error.png"), fullPage: true });

      gate.holdTimelineResponses(agent.agentId);
      await retry.click();
      await gate.waitForHeldTimelineResponse();
      await expect(retry).toBeDisabled();
      await expect(retry).toHaveText("Retrying…");
      await page.screenshot({ path: testInfo.outputPath("2-retry-pending.png"), fullPage: true });

      gate.releaseHeldTimelineResponses();
      await expect(retry).toBeEnabled({ timeout: 30_000 });
      await expect(callout).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath("3-retry-failed.png"), fullPage: true });

      gate.allowTimelineResponses();
      await retry.click();
      await expect(callout).toBeHidden({ timeout: 30_000 });
      await expectTimelinePromptVisible(page, agent.newestPrompt);
      await page.screenshot({ path: testInfo.outputPath("4-recovered.png"), fullPage: true });
    } finally {
      gate.restore();
      await agent.cleanup();
    }
  });

  test("a refused first load offers a retry instead of a dead panel", async ({
    page,
  }, testInfo) => {
    test.setTimeout(120_000);
    const gate = await installDaemonWebSocketGate(page);
    const agent = await seedLongMockAgentTimeline({ turns: 2 });
    try {
      gate.failTimelineResponses(agent.agentId);
      await openAgentRoute(page, agent);

      const callout = page.getByTestId("agent-timeline-sync-error");
      const retry = page.getByTestId("agent-timeline-sync-retry");
      await expect(callout).toBeVisible({ timeout: 60_000 });
      await expect(callout).toContainText("already has an active writer");
      await expect(page.getByTestId("message-input-root").filter({ visible: true })).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath("5-load-error.png"), fullPage: true });

      gate.holdTimelineResponses(agent.agentId);
      await retry.click();
      await gate.waitForHeldTimelineResponse();
      await expect(retry).toBeDisabled();
      gate.releaseHeldTimelineResponses();
      await expect(retry).toBeEnabled({ timeout: 30_000 });
      await expect(callout).toContainText("already has an active writer");
      await page.screenshot({ path: testInfo.outputPath("6-load-retry-failed.png") });

      gate.allowTimelineResponses();
      await retry.click();
      await expect(callout).toBeHidden({ timeout: 30_000 });
      await expectTimelinePromptVisible(page, agent.newestPrompt);
      await page.screenshot({ path: testInfo.outputPath("7-load-recovered.png"), fullPage: true });
    } finally {
      gate.restore();
      await agent.cleanup();
    }
  });
});
