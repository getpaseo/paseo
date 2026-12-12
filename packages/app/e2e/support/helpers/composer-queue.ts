import { expect, type Browser, type Locator, type Page } from "@playwright/test";
import { hideDeveloperToasts } from "../developer-ui.mjs";
import {
  agentStopButton,
  composerLocator,
  expectComposerDraft,
  fillComposerDraft,
  sendDraftToQueue,
} from "./composer";
import { openAgentRoute, seedMockAgentWorkspace, type MockAgentWorkspace } from "./mock-agent";

export interface AgentWithOpenTurn extends MockAgentWorkspace {
  /** Ends the open turn from outside the app, so it also works with every page closed. */
  finishTurn(): Promise<void>;
}

/**
 * A mock agent whose first turn stays open on a plan approval. The turn ends when the test
 * answers it, so nothing here depends on how long a stream runs.
 */
export async function seedAgentWithOpenTurn(input: {
  repoPrefix: string;
  title: string;
}): Promise<AgentWithOpenTurn> {
  const agent = await seedMockAgentWorkspace({
    ...input,
    initialPrompt: "Emit synthetic plan approval.",
  });
  await agent.client.waitForFinish(agent.agentId, 30_000);
  return {
    ...agent,
    async finishTurn() {
      const fetched = await agent.client.fetchAgent({ agentId: agent.agentId });
      const request = fetched?.agent.pendingPermissions[0];
      if (!request) throw new Error("The agent has no open turn to finish");
      await agent.client.respondToPermission(agent.agentId, request.id, { behavior: "allow" });
    },
  };
}

export function queuedRows(page: Page): Locator {
  return page.getByRole("list", { name: "Queued messages" }).getByRole("listitem");
}

export function queuedRow(page: Page, text: string): Locator {
  return queuedRows(page).filter({ hasText: text });
}

export async function queueMessage(page: Page, text: string): Promise<void> {
  await fillComposerDraft(page, text);
  await sendDraftToQueue(page);
  await expect(queuedRow(page, text)).toBeVisible();
  await expectComposerDraft(page, "");
}

export async function editQueuedMessage(page: Page, text: string): Promise<void> {
  await queuedRow(page, text)
    .getByRole("button", { name: "Edit queued message", exact: true })
    .click();
}

export async function cancelQueuedMessage(page: Page, text: string): Promise<void> {
  await queuedRow(page, text)
    .getByRole("button", { name: "Cancel queued message", exact: true })
    .click();
}

export async function sendQueuedMessageNow(page: Page, text: string): Promise<void> {
  await queuedRow(page, text)
    .getByRole("button", { name: "Send queued message now", exact: true })
    .click();
}

export function queuePausedNotice(page: Page): Locator {
  return page.getByText("Queue paused until you send a message", { exact: true });
}

/** Queues through the host, for tests that need more rows than are worth typing. */
export async function queueThroughHost(agent: AgentWithOpenTurn, texts: string[]): Promise<void> {
  for (const text of texts) {
    await agent.client.sendAgentMessage(agent.agentId, text, { activeTurnBehavior: "queue" });
  }
}

/** The composer input and Stop are both fully on screen. */
export async function expectComposerOnScreen(page: Page): Promise<void> {
  await expect(composerLocator(page)).toBeInViewport({ ratio: 1 });
  await expect(agentStopButton(page)).toBeInViewport({ ratio: 1 });
}

/** Turns the mouse wheel over one row, as a user does to move through the queue. */
export async function scrollQueueFrom(page: Page, text: string, deltaY: number): Promise<void> {
  await queuedRow(page, text).hover();
  await page.mouse.wheel(0, deltaY);
}

/** The icon leading a row's "Sent by" line is drawn at its full width. */
export async function expectSenderIconUnsquashed(row: Locator): Promise<void> {
  const icon = await row.locator("svg").first().boundingBox();
  if (!icon) throw new Error("The row has no visible sender icon");
  expect(icon.width).toBeGreaterThanOrEqual(icon.height);
}

/** The queued prompt reached the transcript exactly once and left the queue. */
export async function expectDeliveredOnce(page: Page, text: string): Promise<void> {
  await expect(page.getByTestId("user-message").filter({ hasText: text })).toHaveCount(1, {
    timeout: 30_000,
  });
  await expect(queuedRow(page, text)).toHaveCount(0);
}

export async function expectDeliveredImage(page: Page, text: string): Promise<void> {
  await expect(
    page
      .getByTestId("user-message")
      .filter({ hasText: text })
      .getByRole("button", { name: "Open image attachment" }),
  ).toHaveCount(1);
}

/** A page opened after the first one was closed, with the same stored app data. */
export async function reopenAgent(page: Page, agent: AgentWithOpenTurn): Promise<Page> {
  const reopened = await page.context().newPage();
  await hideDeveloperToasts(reopened);
  await openAgentRoute(reopened, agent);
  return reopened;
}

/** A second client of the same host: its own browser context and its own client id. */
export async function openSecondClient(
  browser: Browser,
  page: Page,
  agent: AgentWithOpenTurn,
): Promise<{ page: Page; close(): Promise<void> }> {
  const context = await browser.newContext({ storageState: await page.context().storageState() });
  const second = await context.newPage();
  await second.addInitScript(() => localStorage.removeItem("@paseo:client-id-v1"));
  await hideDeveloperToasts(second);
  await openAgentRoute(second, agent);
  return { page: second, close: () => context.close() };
}

export interface QueuedHandoffSample {
  inQueue: boolean;
  inTimeline: boolean;
  pausedVisible: boolean;
  workingVisible: boolean;
  rowCount: number;
  anchorTop: number | null;
  distanceFromBottom: number | null;
}

/**
 * Watches every animation frame while a queued prompt moves into the transcript and checks that
 * no painted frame loses the message, duplicates it across queue and timeline, drops the paused
 * notice ahead of the row, starts a working indicator before the prompt is on screen, or shifts
 * the transcript downward during the handoff.
 */
export async function startQueuedHandoffRecorder(
  page: Page,
  promptText: string,
): Promise<{ finish: () => Promise<QueuedHandoffSample[]> }> {
  await page.evaluate((text) => {
    const isVisible = (el: Element | null | undefined) => Boolean(el?.checkVisibility());
    const samples: QueuedHandoffSample[] = [];
    const controller = { active: true, samples };
    (window as unknown as Record<string, unknown>).__paseoQueueHandoffRec = controller;

    const tick = () => {
      if (!controller.active) return;
      const scroller = Array.from(
        document.querySelectorAll('[data-testid="agent-chat-scroll"]'),
      ).find((el) => isVisible(el));
      const queueList = document.querySelector('[role="list"][aria-label="Queued messages"]');
      const rows =
        queueList && isVisible(queueList)
          ? Array.from(queueList.querySelectorAll('[role="listitem"]')).filter((el) =>
              isVisible(el),
            )
          : [];
      const inQueue = rows.some((row) => row.textContent?.includes(text));
      const userMessages = Array.from(
        scroller?.querySelectorAll('[data-testid="user-message"]') ?? [],
      ).filter((el) => isVisible(el));
      const inTimeline = userMessages.some((el) => el.textContent?.includes(text));
      const anchor = userMessages.toReversed().find((el) => !el.textContent?.includes(text));
      const anchorTop = anchor ? Math.round(anchor.getBoundingClientRect().top) : null;
      const distanceFromBottom = scroller
        ? Math.max(
            0,
            Math.round(scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight),
          )
        : null;
      const pausedVisible = Boolean(
        Array.from(document.querySelectorAll("div,span")).find(
          (el) =>
            el.childElementCount === 0 &&
            el.textContent?.trim() === "Queue paused until you send a message" &&
            isVisible(el),
        ),
      );
      const workingVisible = Boolean(
        scroller?.querySelector('[data-testid="turn-working-indicator"]'),
      );
      samples.push({
        inQueue,
        inTimeline,
        pausedVisible,
        workingVisible,
        rowCount: rows.length,
        anchorTop,
        distanceFromBottom,
      });
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }, promptText);

  return {
    finish: async () => {
      try {
        await expectDeliveredOnce(page, promptText);
        await page.waitForTimeout(150);
      } finally {
        await page.evaluate(() => {
          const controller = (window as unknown as Record<string, { active?: boolean } | undefined>)
            .__paseoQueueHandoffRec;
          if (controller) controller.active = false;
        });
      }
      return page.evaluate(() => {
        const controller = (
          window as unknown as Record<string, { samples?: QueuedHandoffSample[] } | undefined>
        ).__paseoQueueHandoffRec;
        return controller?.samples ?? [];
      });
    },
  };
}

export function expectAtomicQueuedHandoff(
  samples: readonly QueuedHandoffSample[],
  options: {
    startedPaused?: boolean;
    expectMonotonicUp?: boolean;
    expectPinnedOnLanding?: boolean;
    expectContinuousWorking?: boolean;
  } = {},
): void {
  expect(samples.length).toBeGreaterThan(0);
  const vanishedFrames = samples.filter((frame) => !frame.inQueue && !frame.inTimeline);
  const duplicateFrames = samples.filter((frame) => frame.inQueue && frame.inTimeline);
  expect(vanishedFrames, "queued message vanished between tray and timeline").toEqual([]);
  expect(duplicateFrames, "queued message duplicated in tray and timeline").toEqual([]);
  if (options.startedPaused) {
    const prematureUnpause = samples.filter((frame) => frame.inQueue && !frame.pausedVisible);
    const spinnerWithoutPrompt = samples.filter(
      (frame) => frame.workingVisible && !frame.inTimeline,
    );
    expect(prematureUnpause, "paused notice vanished before the row left the tray").toEqual([]);
    expect(
      spinnerWithoutPrompt,
      "running indicator appeared before the promoted prompt entered the timeline",
    ).toEqual([]);
  }
  if (options.expectContinuousWorking) {
    const idleFlashFrames = samples.filter((frame) => !frame.workingVisible);
    expect(idleFlashFrames, "working indicator flashed off between turns").toEqual([]);
  }
  if (options.expectMonotonicUp) {
    const downwardDrops: Array<{ from: number; to: number }> = [];
    let prevTop: number | null = null;
    for (const frame of samples) {
      if (frame.anchorTop === null) continue;
      if (prevTop !== null && frame.anchorTop - prevTop > 2) {
        downwardDrops.push({ from: prevTop, to: frame.anchorTop });
      }
      prevTop = frame.anchorTop;
    }
    expect(downwardDrops, "transcript shifted downward during queued handoff").toEqual([]);
  }
  if (options.expectPinnedOnLanding) {
    const landedFrame = samples.find((frame) => frame.inTimeline);
    expect(landedFrame, "promoted prompt never landed in timeline").toBeDefined();
    expect(
      landedFrame?.distanceFromBottom ?? Number.POSITIVE_INFINITY,
      "scrolled-up Send now did not pin to bottom on the landing frame",
    ).toBeLessThanOrEqual(2);
  }
}
