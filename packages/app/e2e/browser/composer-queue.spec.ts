import { expect, test } from "../support/fixtures";
import { expectAgentIdle } from "../support/helpers/agent-stream";
import {
  attachComposerTestImage,
  cancelAgent,
  composerLocator,
  configureComposerQueueSend,
  expectAttachmentPill,
  expectComposerDraft,
  expectComposerVisible,
  fillComposerDraft,
  sendDraftToQueue,
  startRunningMockAgent,
  submitMessage,
} from "../support/helpers/composer";
import {
  cancelQueuedMessage,
  editQueuedMessage,
  expectAtomicQueuedHandoff,
  expectDeliveredImage,
  expectComposerOnScreen,
  expectDeliveredOnce,
  expectSenderIconUnsquashed,
  openSecondClient,
  queuedRow,
  queuedRows,
  queueMessage,
  queuePausedNotice,
  queueThroughHost,
  reopenAgent,
  scrollQueueFrom,
  seedAgentWithOpenTurn,
  sendQueuedMessageNow,
  startQueuedHandoffRecorder,
} from "../support/helpers/composer-queue";
import {
  appendSettledTimelineTurns,
  createSettledMockAgent,
} from "../support/helpers/assistant-images";
import { openAgentRoute } from "../support/helpers/mock-agent";
import { seedWorkspace } from "../support/helpers/seed-client";

const isAgentRunning = (snapshot: { status: string }) => snapshot.status === "running";

test.describe("Composer queue", () => {
  test("a queued image prompt can be edited, survives a reload, and is delivered once", async ({
    page,
  }) => {
    const prompt = "Describe this screenshot.";
    const revised = "Describe this screenshot in one line.";
    const agent = await seedAgentWithOpenTurn({ repoPrefix: "queue-edit-", title: "Queue edit" });
    try {
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);

      await test.step("queue a prompt with an image", async () => {
        await attachComposerTestImage(page);
        await expectAttachmentPill(page, "composer-image-attachment-pill");
        await queueMessage(page, prompt);
        await expect(queuedRow(page, prompt)).toContainText("1 attachment");
      });

      await test.step("Edit takes the text and image back into the composer", async () => {
        await editQueuedMessage(page, prompt);
        await expect(queuedRows(page)).toHaveCount(0);
        await expectComposerDraft(page, prompt);
        await expectAttachmentPill(page, "composer-image-attachment-pill");
        await expect(composerLocator(page)).toBeFocused();
      });

      await test.step("queue the revised prompt with the same image", async () => {
        await queueMessage(page, revised);
        await expect(queuedRow(page, revised)).toContainText("1 attachment");
      });

      await test.step("the row is still there after a reload", async () => {
        await page.reload();
        await expect(queuedRow(page, revised)).toBeVisible({ timeout: 30_000 });
        await expect(queuedRows(page)).toHaveCount(1);
      });

      await test.step("the prompt is delivered once when the turn ends", async () => {
        await agent.finishTurn();
        await expectDeliveredOnce(page, revised);
        await expectDeliveredImage(page, revised);
        await expect(queuedRows(page)).toHaveCount(0);
      });
    } finally {
      await agent.cleanup();
    }
  });

  test("Stop pauses the queue until the user sends a row", async ({ page }) => {
    const prompt = "Run after I say so.";
    const agent = await seedAgentWithOpenTurn({ repoPrefix: "queue-held-", title: "Queue held" });
    try {
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);
      await queueMessage(page, prompt);
      await expect(queuePausedNotice(page)).toHaveCount(0);

      await cancelAgent(page);

      await expectAgentIdle(page);
      await expect(queuePausedNotice(page)).toBeVisible();
      await expect(queuedRow(page, prompt)).toBeVisible();

      await sendQueuedMessageNow(page, prompt);

      await expectDeliveredOnce(page, prompt);
      await expect(queuePausedNotice(page)).toHaveCount(0);
    } finally {
      await agent.cleanup();
    }
  });

  test("Send now with the queue send behavior steers instead of interrupting", async ({ page }) => {
    const prompt = "Fold this into the running turn.";
    await configureComposerQueueSend(page);
    const agent = await seedAgentWithOpenTurn({ repoPrefix: "queue-steer-", title: "Queue steer" });
    try {
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);
      await queueMessage(page, prompt);

      await sendQueuedMessageNow(page, prompt);

      await expectDeliveredOnce(page, prompt);
      // Steering keeps the open turn, so its plan approval is still waiting. An interrupt
      // would have replaced the turn and dropped it.
      const fetched = await agent.client.fetchAgent({ agentId: agent.agentId });
      expect(fetched?.agent.pendingPermissions).toHaveLength(1);
    } finally {
      await agent.cleanup();
    }
  });

  test("the desktop send default holds two sends in order until the turn ends", async ({
    page,
  }, testInfo) => {
    test.setTimeout(120_000);
    const first = "First follow-up after the turn.";
    const second = "Second follow-up after the turn.";
    await page.addInitScript(() => {
      window.paseoDesktop = {
        platform: "linux",
        events: { on: () => () => {} },
        invoke: async () => null,
      };
    });
    const agent = await startRunningMockAgent(page, {
      prefix: `queue-default-${testInfo.workerIndex}-`,
      model: "ten-second-stream",
      prompt: "Keep this turn running while two follow-ups queue.",
    });
    try {
      await test.step("a plain Enter queues each send while the turn runs", async () => {
        await submitMessage(page, first);
        await expect(queuedRow(page, first)).toBeVisible();
        await submitMessage(page, second);
        await expect(queuedRows(page)).toContainText([first, second]);
        await expect(page.getByTestId("user-message").filter({ hasText: first })).toHaveCount(0);
        await expect(page.getByTestId("user-message").filter({ hasText: second })).toHaveCount(0);
      });

      await test.step("both follow-ups land in send order once the turn ends", async () => {
        await expectDeliveredOnce(page, first);
        await expectDeliveredOnce(page, second);
        await expect(queuedRows(page)).toHaveCount(0);
        await expectAgentIdle(page);
        const timeline = page.getByTestId(/^(user|assistant)-message$/);
        await expect(timeline).toContainText([
          "end of synthetic stream",
          first,
          second,
          "end of synthetic stream",
        ]);
      });

      await test.step("a send while idle starts immediately", async () => {
        const prompt = "Start a turn from idle.";
        await submitMessage(page, prompt);
        await expectDeliveredOnce(page, prompt);
        await expect(queuedRows(page)).toHaveCount(0);
      });
    } finally {
      await agent.cleanup();
    }
  });

  test("the host delivers a queued prompt with every client closed", async ({ page }) => {
    const prompt = "Continue while I am away.";
    const agent = await seedAgentWithOpenTurn({
      repoPrefix: "queue-closed-",
      title: "Queue closed",
    });
    try {
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);
      await queueMessage(page, prompt);

      await page.close();
      await agent.finishTurn();
      await agent.client.waitForFinish(agent.agentId, 30_000);
      const reopened = await reopenAgent(page, agent);

      await expectDeliveredOnce(reopened, prompt);
      await expect(queuedRows(reopened)).toHaveCount(0);
    } finally {
      await agent.cleanup();
    }
  });

  test("two clients share one queue", async ({ browser, page }) => {
    const unwanted = "Do not run this one.";
    const urgent = "Run this one now.";
    const agent = await seedAgentWithOpenTurn({ repoPrefix: "queue-sync-", title: "Queue sync" });
    try {
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);
      const second = await openSecondClient(browser, page, agent);
      try {
        await expectComposerVisible(second.page);

        await test.step("a row queued on one client appears on the other", async () => {
          await queueMessage(page, unwanted);
          await expect(queuedRow(second.page, unwanted)).toBeVisible();
          await fillComposerDraft(second.page, urgent);
          await sendDraftToQueue(second.page);
          await expect(queuedRows(page)).toContainText([unwanted, urgent]);
        });

        await test.step("Cancel on one client removes the row on the other", async () => {
          await cancelQueuedMessage(second.page, unwanted);
          await expect(queuedRow(page, unwanted)).toHaveCount(0);
        });

        await test.step("Send now on one client updates the other", async () => {
          await sendQueuedMessageNow(page, urgent);
          await expectDeliveredOnce(second.page, urgent);
          await expect(
            second.page.getByTestId("user-message").filter({ hasText: unwanted }),
          ).toHaveCount(0);
        });
      } finally {
        await second.close();
      }
    } finally {
      await agent.cleanup();
    }
  });

  test("switching away from a retained agent tab and returning catches up on queue changes", async ({
    page,
  }) => {
    const initial = "Initial queued row.";
    const hidden = "Arrived while hidden.";
    const agent = await seedAgentWithOpenTurn({
      repoPrefix: "queue-hidden-",
      title: "Queue first",
    });
    try {
      await agent.client.createAgent({
        provider: "mock",
        cwd: agent.cwd,
        workspaceId: agent.workspaceId,
        title: "Queue second",
        modeId: "load-test",
        model: "e2e-fast-stream",
      });
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);
      await queueMessage(page, initial);

      await page.getByRole("button", { name: "Queue second", exact: true }).click();
      await queueThroughHost(agent, [hidden]);

      await page.getByRole("button", { name: "Queue first", exact: true }).click();
      await expect(queuedRows(page)).toContainText([initial, hidden]);
    } finally {
      await agent.cleanup();
    }
  });

  test("a long queue scrolls without pushing the composer off screen", async ({ page }) => {
    const texts = Array.from({ length: 20 }, (_, index) => `Queued update ${index + 1}.`);
    const first = "Queued update 1.";
    const last = "Queued update 20.";
    const agent = await seedAgentWithOpenTurn({ repoPrefix: "queue-long-", title: "Queue long" });
    try {
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);
      await queueThroughHost(agent, texts);
      await expect(queuedRows(page)).toHaveCount(20);

      for (const viewport of [
        { width: 1280, height: 800 },
        { width: 390, height: 844 },
        // A phone with its keyboard open.
        { width: 390, height: 500 },
      ]) {
        await test.step(`${viewport.width}x${viewport.height}`, async () => {
          await page.setViewportSize(viewport);
          await expect(queuedRow(page, first)).toBeVisible();
          await expectComposerOnScreen(page);

          await scrollQueueFrom(page, first, 5000);
          // Scrolled to the end, a fractional frame height can clip a sub-pixel of the row.
          await expect(queuedRow(page, last)).toBeInViewport({ ratio: 0.99 });
          await expectComposerOnScreen(page);

          await scrollQueueFrom(page, last, -5000);
          await expect(queuedRow(page, first)).toBeInViewport({ ratio: 1 });
        });
      }
    } finally {
      await agent.cleanup();
    }
  });

  test("a message queued by another agent can be cancelled but not edited", async ({ page }) => {
    const message = "The release notes are ready for review.";
    const agent = await seedAgentWithOpenTurn({
      repoPrefix: "queue-sender-",
      title: "Queue recipient",
    });
    try {
      const sender = await agent.client.createAgent({
        provider: "mock",
        cwd: agent.cwd,
        workspaceId: agent.workspaceId,
        title: "Release coordination and changelog verification helper for the mobile team",
        model: "e2e-fast-stream",
      });
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);

      await agent.client.sendAgentMessage(agent.agentId, message, {
        sourceAgentId: sender.id,
        activeTurnBehavior: "queue",
      });

      const row = queuedRow(page, message);
      await expect(row).toContainText("Sent by Release coordination");
      await expect(row.getByRole("button", { name: "Send queued message now" })).toBeEnabled();
      await expect(row.getByRole("button", { name: "Cancel queued message" })).toBeEnabled();
      await expect(row.getByRole("button", { name: "Edit queued message" })).toHaveCount(0);

      await test.step("a long sender name truncates without squashing its icon", async () => {
        await page.setViewportSize({ width: 390, height: 844 });
        await expect(row).toBeInViewport();
        await expectSenderIconUnsquashed(row);
      });

      await cancelQueuedMessage(page, message);

      await expect(queuedRows(page)).toHaveCount(0);
    } finally {
      await agent.cleanup();
    }
  });

  test("editing a queued image prompt on a short phone viewport keeps remaining queued rows visible", async ({
    page,
  }) => {
    const withImage = "Describe this screenshot.";
    const remaining = Array.from({ length: 4 }, (_, index) => `Remaining update ${index + 1}.`);
    const agent = await seedAgentWithOpenTurn({
      repoPrefix: "queue-compact-edit-",
      title: "Queue compact edit",
    });
    try {
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);

      await attachComposerTestImage(page);
      await expectAttachmentPill(page, "composer-image-attachment-pill");
      await queueMessage(page, withImage);
      await queueThroughHost(agent, remaining);
      await expect(queuedRows(page)).toHaveCount(5);

      await page.setViewportSize({ width: 390, height: 500 });
      await editQueuedMessage(page, withImage);
      await expectComposerDraft(page, withImage);
      await expectAttachmentPill(page, "composer-image-attachment-pill");
      await expect(composerLocator(page)).toBeInViewport({ ratio: 1 });
      await expect(
        page.getByRole("button", { name: "Send and steer", exact: true }),
      ).toBeInViewport({
        ratio: 1,
      });

      // The queue scroll viewport must keep a readable slice (>= 90px) above the restored image pill,
      // not collapse to a sliver inside a 0.6*viewport slot clamp.
      const scrollFrameHeight = await page
        .getByRole("list", { name: "Queued messages" })
        .evaluate((list) => {
          const scrollView = list.parentElement?.parentElement;
          return scrollView ? scrollView.getBoundingClientRect().height : 0;
        });
      expect(scrollFrameHeight).toBeGreaterThanOrEqual(90);
    } finally {
      await agent.cleanup();
    }
  });

  test("queued prompts hand off to the transcript atomically on Send now, auto-dequeue, and scrolled-up Send now", async ({
    page,
  }) => {
    const workspace = await seedWorkspace({ repoPrefix: "queue-handoff-" });
    try {
      const agent = await createSettledMockAgent(workspace, "Queue handoff");
      await appendSettledTimelineTurns(workspace.client, agent, 10);
      await openAgentRoute(page, { workspaceId: agent.workspaceId, agentId: agent.id });
      await expectComposerVisible(page);
      await expectAgentIdle(page);

      await test.step("Send now from a paused queue moves the prompt in one atomic frame", async () => {
        await fillComposerDraft(page, "Start a running turn before pausing.");
        await composerLocator(page).press("Enter");
        await workspace.client.waitForAgentUpsert(agent.id, isAgentRunning, 10_000);
        await expect(page.getByTestId("turn-working-indicator")).toBeVisible();
        const promoted = "Promoted paused follow-up.";
        await queueMessage(page, promoted);
        await cancelAgent(page);
        await expectAgentIdle(page);
        await expect(queuePausedNotice(page)).toBeVisible();

        const recorder = await startQueuedHandoffRecorder(page, promoted);
        await sendQueuedMessageNow(page, promoted);
        const frames = await recorder.finish();
        expectAtomicQueuedHandoff(frames, { startedPaused: true, expectMonotonicUp: true });
        await cancelAgent(page);
        await expectAgentIdle(page);
      });

      await test.step("Auto-dequeue on turn end moves queued prompts without vanishing or duplicating", async () => {
        const autoQueued = "Auto-dequeued follow-up.";
        await fillComposerDraft(page, "Run a turn that finishes naturally before auto-dequeue.");
        await composerLocator(page).press("Enter");
        await workspace.client.waitForAgentUpsert(agent.id, isAgentRunning, 10_000);
        await expect(page.getByTestId("turn-working-indicator")).toBeVisible();
        await queueMessage(page, autoQueued);

        const recorder = await startQueuedHandoffRecorder(page, autoQueued);
        const frames = await recorder.finish();
        expectAtomicQueuedHandoff(frames, {
          expectMonotonicUp: true,
          expectContinuousWorking: true,
        });
        await cancelAgent(page);
        await expectAgentIdle(page);
      });

      await test.step("Send now while scrolled up immediately scrolls the sent message into view", async () => {
        await fillComposerDraft(page, "Start a running turn before scrolled-up pause.");
        await composerLocator(page).press("Enter");
        await workspace.client.waitForAgentUpsert(agent.id, isAgentRunning, 10_000);
        await expect(page.getByTestId("turn-working-indicator")).toBeVisible();
        const scrolledPrompt = "Scrolled-up promoted follow-up.";
        await queueMessage(page, scrolledPrompt);
        await cancelAgent(page);
        await expectAgentIdle(page);
        await expect(queuePausedNotice(page)).toBeVisible();

        const scroller = page.getByTestId("agent-chat-scroll").first();
        await scroller.hover();
        await page.mouse.wheel(0, -600);
        await expect(page.getByTestId("scroll-to-bottom-button")).toBeVisible();

        const recorder = await startQueuedHandoffRecorder(page, scrolledPrompt);
        await sendQueuedMessageNow(page, scrolledPrompt);
        const frames = await recorder.finish();
        expectAtomicQueuedHandoff(frames, { startedPaused: true, expectPinnedOnLanding: true });
        await expect(
          page.getByTestId("user-message").filter({ hasText: scrolledPrompt }),
        ).toBeInViewport();
        await expect(page.getByTestId("scroll-to-bottom-button")).toHaveCount(0);
        await cancelAgent(page);
        await expectAgentIdle(page);
      });
    } finally {
      await workspace.cleanup();
    }
  });
});
