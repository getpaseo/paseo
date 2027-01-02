import { WEB_SURFACE_PLANE } from "../../src/lib/web-surface-plane";
import type { Locator, Page } from "@playwright/test";
import { expect, test as base } from "../support/fixtures";
import {
  composerLocator,
  expectComposerVisible,
  submitMessageWithButton,
} from "../support/helpers/composer";
import {
  type AgentUsageScript,
  closeContextWindowSheet,
  contextWindowDetails,
  expectRefreshButtons,
  expiredLogin,
  gate,
  hoverContextWindowMeter,
  leaveContextWindowMeter,
  type MockAgentSession,
  moveOntoContextWindowDetails,
  onPersonalLogin,
  onWorkLogin,
  openAgent,
  pressContextWindowMeter,
  qaScreenshot,
  recordContextWindowFrames,
  recordTabSwitchFrames,
  frameShowsUsage,
  refreshUsageCard,
  reloadAgent,
  scriptAgentUsage,
  seedAgentWithContextWindow,
  usageCard,
} from "../support/helpers/context-window";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { claudeAndCodexReports, expectUnpinnableRows } from "../support/helpers/usage-sidebar-item";
import { installLoginUsage } from "../support/helpers/usage-login";
import { installUsageReportsFixture } from "../support/helpers/usage-reports";
import { seedWorkspace } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";

const test = base.extend<{ agent: MockAgentSession }>({
  agent: async ({ page: _page }, provide) => {
    const agent = await seedAgentWithContextWindow();
    try {
      await provide(agent);
    } finally {
      await agent.cleanup();
    }
  },
});

// The outer meter owns the accessible usage label; its SVG is decorative.
async function expectDecorativeContextRing(meter: Locator): Promise<void> {
  const ring = meter.locator("svg");
  await expect(ring).toHaveAttribute("aria-hidden", "true");
  await expect(ring).not.toHaveAttribute("accessibilityElementsHidden");
  await expect(ring).not.toHaveAttribute("importantForAccessibility");
}

// Where the progress arc is painted, as its centroid relative to the ring's centre in pixels.
// Reads the rendered pixels, so any rotation that does not reach the screen counts as none.
async function progressArcCentroid(meter: Locator): Promise<{ x: number; y: number }> {
  const ring = meter.locator("svg");
  const progressColor = await ring
    .locator("circle")
    .last()
    .evaluate((circle) => getComputedStyle(circle).stroke);
  const screenshot = await ring.screenshot();
  return ring.evaluate(
    async (_svg, { png, color }) => {
      const image = await createImageBitmap(
        await (await fetch(`data:image/png;base64,${png}`)).blob(),
      );
      const canvas = new OffscreenCanvas(image.width, image.height);
      const context = canvas.getContext("2d")!;
      context.drawImage(image, 0, 0);
      const { data } = context.getImageData(0, 0, image.width, image.height);
      const [r, g, b] = color.match(/\d+/g)!.map(Number);
      let sumX = 0;
      let sumY = 0;
      let count = 0;
      for (let y = 0; y < image.height; y += 1) {
        for (let x = 0; x < image.width; x += 1) {
          const i = (y * image.width + x) * 4;
          const distance =
            Math.abs(data[i] - r) + Math.abs(data[i + 1] - g) + Math.abs(data[i + 2] - b);
          if (distance < 40) {
            sumX += x;
            sumY += y;
            count += 1;
          }
        }
      }
      if (count === 0) {
        throw new Error(`No pixels painted in the progress colour ${color}`);
      }
      return { x: sumX / count - image.width / 2, y: sumY / count - image.height / 2 };
    },
    { png: screenshot.toString("base64"), color: progressColor },
  );
}

test.describe("context window meter", () => {
  test("draws usage clockwise from twelve o'clock", async ({ page }) => {
    test.setTimeout(180_000);
    // 32,000 of the mock's 128,000-token window: a quarter, from twelve to three o'clock.
    const session = await seedMockAgentWorkspace({
      repoPrefix: "context-window-meter-",
      title: "Context window meter e2e",
      initialPrompt: "emit 32000 byte file agent stream payload",
    });
    try {
      await openAgentRoute(page, session);
      await expectComposerVisible(page);
      const meter = page.getByTestId("context-window-meter");
      await expect(meter).toHaveAccessibleName(/25%/, { timeout: 30_000 });

      await expectDecorativeContextRing(meter);
      const centroid = await progressArcCentroid(meter);
      expect(centroid.x).toBeGreaterThan(1);
      expect(centroid.y).toBeLessThan(-1);
    } finally {
      await session.cleanup();
    }
  });
});

const DESKTOP = { width: 1440, height: 900 };
const COMPACT = { width: 390, height: 844 };
const LOGIN_EXPIRED = /^Sign-in expired .*Run claude to refresh it\.$/;

test("the first touch opens context details and moving the mouse keeps them open", async ({
  page,
  agent,
}) => {
  await page.setViewportSize(DESKTOP);
  await openAgent(page, agent);
  const meter = page.getByTestId("context-window-meter");
  await expect(meter).toBeVisible();
  await page.mouse.move(0, 0);
  const point = await meter.evaluate((el) => {
    const { x, y, width, height } = el.getBoundingClientRect();
    return { x: x + width / 2, y: y + height / 2 };
  });
  const session = await page.context().newCDPSession(page);
  await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
  await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await expect(contextWindowDetails(page).getByRole("button", { name: "Close" })).toBeVisible();
  await page.mouse.move(100, 100);
  await closeContextWindowSheet(page);
  await hoverContextWindowMeter(page);
});

for (const layout of [
  {
    name: "desktop",
    viewport: DESKTOP,
    open: hoverContextWindowMeter,
    close: leaveContextWindowMeter,
  },
  {
    name: "compact",
    viewport: COMPACT,
    open: pressContextWindowMeter,
    close: closeContextWindowSheet,
  },
]) {
  test(`shows account usage before the first turn (${layout.name})`, async ({ page }) => {
    test.setTimeout(180_000);
    const source = await installLoginUsage({
      status: "available",
      windows: [{ id: "session", label: "Session", usedPct: 31 }],
    });
    try {
      const agent = await seedMockAgentWorkspace({
        repoPrefix: "context-window-empty-",
        title: "Agent before its first turn",
      });
      try {
        await page.setViewportSize(layout.viewport);
        await openAgent(page, agent);

        await test.step("the empty meter opens context details and account usage", async () => {
          const details = await layout.open(page, "Context window: No context data");
          await expect(details.getByText("No context data", { exact: true })).toBeVisible();
          await expect(details.getByText("0% used", { exact: true })).toHaveCount(0);
          await expect(details.getByText(/tokens$/)).toHaveCount(0);
          const account = usageCard(details, "login-journey:account");
          await expect(account.getByText("Session", { exact: true })).toBeVisible();
          await expect(account.getByText("31% used", { exact: true })).toBeVisible();
          await qaScreenshot(page, `context-without-data-${layout.name}`);
          await layout.close(page);
        });

        await test.step("the first context reading replaces the empty state", async () => {
          await submitMessageWithButton(page, "emit 32000 byte file agent stream payload");
          const details = await layout.open(page);
          await expect(details.getByText("25% used", { exact: true })).toBeVisible();
          await expect(details.getByText("32k / 128k tokens", { exact: true })).toBeVisible();
          await expect(details.getByText("No context data", { exact: true })).toHaveCount(0);
          await expect(
            usageCard(details, "login-journey:account").getByText("31% used", { exact: true }),
          ).toBeVisible();
        });
      } finally {
        await agent.cleanup();
      }
    } finally {
      await source.cleanup();
    }
  });
}

type OpenDetails = (page: Page) => Promise<Locator>;
type Shot = (state: string) => Promise<void>;

/** Two reports on the agent's login stream in; the details show each card as it arrives. */
async function expectCardsToStreamIn(
  page: Page,
  usage: AgentUsageScript,
  openDetails: OpenDetails,
  shot: Shot,
): Promise<Locator> {
  const [claude, codex] = claudeAndCodexReports();
  const first = gate();
  const second = gate();
  usage.answerNext({
    stream: [first.promise, onWorkLogin(claude), second.promise, onWorkLogin(codex)],
  });
  const details = await openDetails(page);
  await expect(details.getByText("Loading usage...", { exact: true })).toBeVisible();
  await shot("loading");

  first.open();
  await expect(
    usageCard(details, "claude:work").getByText("work@example.com", { exact: true }),
  ).toBeVisible();
  await expect(details.getByText("Loading usage...", { exact: true })).toHaveCount(0);
  await expect(usageCard(details, "codex:work")).toHaveCount(0);
  await shot("streaming");

  second.open();
  await expect(
    usageCard(details, "codex:work").getByText("Session", { exact: true }),
  ).toBeVisible();
  // Only the agent's login, never the host's default one, and no pins.
  await expect(details.getByText("dev@example.com", { exact: true })).toHaveCount(0);
  await expectUnpinnableRows(details);
  return details;
}

async function expectFailedRequestSentence(
  page: Page,
  usage: AgentUsageScript,
  openDetails: OpenDetails,
  shot: Shot,
): Promise<void> {
  usage.answerNext({ error: "Unknown agent" });
  await reloadAgent(page);
  const details = await openDetails(page);
  await expect(
    details.getByText("Unable to load usage: Unknown agent", { exact: true }),
  ).toBeVisible();
  await shot("error");
}

async function expectOnlyContextWindowWithoutUsage(
  page: Page,
  usage: AgentUsageScript,
  openDetails: OpenDetails,
  shot: Shot,
): Promise<void> {
  usage.stopReportingUsage();
  await reloadAgent(page);
  const details = await openDetails(page);
  await expect(details.getByText("25% used", { exact: true })).toBeVisible();
  await expect(details.getByText("Loading usage...", { exact: true })).toHaveCount(0);
  await expect(details.getByText("work@example.com", { exact: true })).toHaveCount(0);
  await shot("unsupported");
}

for (const theme of ["light", "dark"] as const) {
  test(`the context window hover card shows the agent's usage (${theme})`, async ({
    page,
    agent,
  }) => {
    test.setTimeout(240_000);
    const [claude] = claudeAndCodexReports();
    const usage = await scriptAgentUsage(page);
    await page.emulateMedia({ colorScheme: theme });
    await page.setViewportSize(DESKTOP);
    await openAgent(page, agent);
    const shot: Shot = (state) => qaScreenshot(page, `hover-card-desktop-${theme}-${state}`);

    await test.step("reports stream in one card at a time, each with Refresh", async () => {
      const card = await expectCardsToStreamIn(page, usage, hoverContextWindowMeter, shot);
      await expectRefreshButtons(card, 2);
      await shot("ready");
      expect(usage.agentRequests()).toEqual([agent.agentId]);
    });

    await test.step("the card stays open while the pointer moves onto it", async () => {
      const card = contextWindowDetails(page);
      await moveOntoContextWindowDetails(page, card);
      await page.waitForTimeout(300);
      await expect(card).toBeVisible();
    });

    await test.step("Refresh keeps the card open and replaces it with the new report", async () => {
      const refreshed = gate();
      usage.answerNext({ stream: [refreshed.promise, expiredLogin(onWorkLogin(claude))] });
      const card = contextWindowDetails(page);
      await refreshUsageCard(card, "Claude");
      await expect(card.getByRole("button", { name: "Refresh Claude" })).toBeDisabled();
      // Past the card's close grace, with the pointer still on the card.
      await page.waitForTimeout(500);
      await expect(card).toBeVisible();
      refreshed.open();
      await expect(card.getByText(LOGIN_EXPIRED)).toBeVisible();
      expect(usage.refreshedAgents()).toEqual([agent.agentId]);
    });

    await test.step("after a resume under another login, only that login shows", async () => {
      // Refresh can retain focus; return to the composer before testing pointer dismissal.
      await composerLocator(page).focus();
      // Closed while the old login's report is still on its way.
      await leaveContextWindowMeter(page);
      const slowSource = gate();
      usage.answerNext({ stream: [slowSource.promise, onWorkLogin(claude)] });
      const closedEarly = await hoverContextWindowMeter(page);
      await expect(usageCard(closedEarly, "claude:work").getByText(LOGIN_EXPIRED)).toBeVisible();
      await leaveContextWindowMeter(page);

      await usage.resumeAgent(agent);
      const resumed = gate();
      const finished = gate();
      usage.answerNext({
        stream: [resumed.promise, onPersonalLogin(claude), finished.promise],
      });
      const card = await hoverContextWindowMeter(page);
      await expect(card.getByText("Loading usage...", { exact: true })).toBeVisible();
      await expect(card.getByText("work@example.com", { exact: true })).toHaveCount(0);

      // The old login's report lands during the new request, before the new login's.
      slowSource.open();
      resumed.open();
      await expect(
        usageCard(card, "claude:personal").getByText("personal@example.com", { exact: true }),
      ).toBeVisible();
      await expect(card.getByText("work@example.com", { exact: true })).toHaveCount(0);
      finished.open();
    });

    await test.step("a report with a problem shows it on the card", async () => {
      usage.answerNext([expiredLogin(onWorkLogin(claude))]);
      await reloadAgent(page);
      const card = await hoverContextWindowMeter(page);
      await expect(card.getByText(LOGIN_EXPIRED)).toBeVisible();
      await shot("problem");
    });

    await test.step("a failed request says so in a sentence", async () => {
      await expectFailedRequestSentence(page, usage, hoverContextWindowMeter, shot);
    });

    await test.step("a host without usage reports shows only the context window", async () => {
      await expectOnlyContextWindowWithoutUsage(page, usage, hoverContextWindowMeter, shot);
      // One request per open that had usage; this one sends none.
      expect(usage.agentRequests()).toHaveLength(6);
    });
  });

  test(`the context window sheet shows the agent's usage and refreshes it (${theme})`, async ({
    page,
    agent,
  }) => {
    test.setTimeout(240_000);
    const [claude] = claudeAndCodexReports();
    const usage = await scriptAgentUsage(page);
    await page.emulateMedia({ colorScheme: theme });
    await page.setViewportSize(COMPACT);
    await openAgent(page, agent);
    const shot: Shot = (state) => qaScreenshot(page, `sheet-compact-${theme}-${state}`);

    await test.step("reports stream in one card at a time, each with Refresh", async () => {
      const sheet = await expectCardsToStreamIn(page, usage, pressContextWindowMeter, shot);
      await expectRefreshButtons(sheet, 2);
      // Without hover, each card prints its freshness instead of a Refresh tooltip.
      await expect(sheet.getByText("Updated just now", { exact: true })).toHaveCount(2);
      await shot("ready");
      expect(usage.agentRequests()).toEqual([agent.agentId]);
    });

    await test.step("Refresh replaces the card with the source's new report", async () => {
      usage.answerNext([expiredLogin(onWorkLogin(claude))]);
      const sheet = contextWindowDetails(page);
      await refreshUsageCard(sheet, "Claude");
      await expect(sheet.getByText(LOGIN_EXPIRED)).toBeVisible();
      expect(usage.refreshedAgents()).toEqual([agent.agentId]);
      await shot("problem");
    });

    await test.step("Close dismisses the sheet", async () => {
      await closeContextWindowSheet(page);
    });

    await test.step("a failed request says so in a sentence", async () => {
      await expectFailedRequestSentence(page, usage, pressContextWindowMeter, shot);
    });

    await test.step("a host without usage reports shows only the context window", async () => {
      await expectOnlyContextWindowWithoutUsage(page, usage, pressContextWindowMeter, shot);
      expect(usage.agentRequests()).toHaveLength(3);
    });
  });
}

test("an open with loaded usage paints it in its first frame and never moves", async ({
  page,
  agent,
}) => {
  const [claude] = claudeAndCodexReports();
  const usage = await scriptAgentUsage(page);
  await page.setViewportSize(DESKTOP);
  await openAgent(page, agent);
  usage.answerNext([onWorkLogin(claude)]);
  const loaded = await hoverContextWindowMeter(page);
  await expect(usageCard(loaded, "claude:work")).toBeVisible();
  await leaveContextWindowMeter(page);

  // The reopen's own request stays unanswered until the card has been on screen a while.
  const refetch = gate();
  usage.answerNext({ stream: [refetch.promise, onWorkLogin(claude)] });
  const recording = await recordContextWindowFrames(page);
  const reopened = await hoverContextWindowMeter(page);
  await page.waitForTimeout(300);
  refetch.open();
  await page.waitForTimeout(300);
  await expect(usageCard(reopened, "claude:work")).toBeVisible();
  const frames = (await recording.stop()).filter((frame) => frame.mounted);
  await leaveContextWindowMeter(page);

  expect(frames.filter((frame) => frame.loading)).toEqual([]);
  expect(frames.filter((frame) => frame.usageCards !== 1)).toEqual([]);
  expect(new Set(frames.map((frame) => frame.bottom)).size).toBe(1);
});

test("usage arriving after the card opens never moves its bottom edge", async ({ page, agent }) => {
  const [claude] = claudeAndCodexReports();
  const usage = await scriptAgentUsage(page);
  await page.setViewportSize(DESKTOP);
  await openAgent(page, agent);

  const arrival = gate();
  usage.answerNext({ stream: [arrival.promise, onWorkLogin(claude)] });
  const recording = await recordContextWindowFrames(page);
  const card = await hoverContextWindowMeter(page);
  await expect(card.getByText("Loading usage...", { exact: true })).toBeVisible();
  arrival.open();
  await expect(usageCard(card, "claude:work")).toBeVisible();
  await page.waitForTimeout(300);
  const frames = (await recording.stop()).filter((frame) => frame.mounted);
  await leaveContextWindowMeter(page);

  expect(frames.some((frame) => frame.loading)).toBe(true);
  expect(frames.at(-1)?.usageCards).toBe(1);
  expect(new Set(frames.map((frame) => frame.bottom)).size).toBe(1);
});

test("context details support keyboard entry and dismiss when the viewport moves", async ({
  page,
  agent,
}) => {
  const usage = await scriptAgentUsage(page);
  await page.setViewportSize(DESKTOP);
  await openAgent(page, agent);
  await submitMessageWithButton(page, "withhold synthetic user message until interrupted");
  const stop = page.getByRole("button", { name: /stop|cancel/i }).first();
  await expect(stop).toBeVisible();
  const [claude] = claudeAndCodexReports();
  usage.answerNext([onPersonalLogin(claude)]);
  const meter = page.getByTestId("context-window-meter");
  const trigger = page.getByRole("button", {
    name: (await meter.getAttribute("aria-label"))!,
    exact: true,
  });
  await expect(trigger).toHaveAttribute("tabindex", "0");
  await trigger.focus();
  const details = contextWindowDetails(page);
  await expect(details).toBeVisible();
  await expect(details.getByRole("button", { name: "Refresh Claude", exact: true })).toBeVisible();
  await trigger.press("ArrowDown");
  await expect(details.getByRole("button", { name: "Refresh Claude", exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(details).toHaveCount(0);
  await expect(stop).toBeVisible();
  await expect(trigger).toBeFocused();
  for (const key of ["Enter", " "]) {
    usage.answerNext([onPersonalLogin(claude)]);
    await trigger.press(key);
    await expect(details).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(details).toHaveCount(0);
    await expect(stop).toBeVisible();
    await expect(trigger).toBeFocused();
  }
  usage.answerNext([onPersonalLogin(claude)]);
  await trigger.press("ArrowDown");
  await expect(details).toBeVisible();
  await expect(details.getByRole("button", { name: "Refresh Claude", exact: true })).toBeFocused();
  await page.keyboard.press("ControlOrMeta+b");
  await expect(details).toHaveCount(0);
  await expect(trigger).toBeFocused();
  usage.answerNext([onPersonalLogin(claude)]);
  await trigger.press("ArrowDown");
  await expect(details).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 850 });
  await expect(details).toHaveCount(0);
});

test("context details stay open while the chat streams", async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize(DESKTOP);
  const session = await seedMockAgentWorkspace({
    repoPrefix: "context-window-streaming-",
    title: "Context details while streaming",
    model: "ten-second-stream",
  });
  try {
    await openAgentRoute(page, session);
    await expectComposerVisible(page);
    await submitMessageWithButton(page, "Stream while the context details are open.");
    const stop = page.getByRole("button", { name: /stop|cancel/i }).first();
    await expect(stop).toBeVisible();
    const details = await pressContextWindowMeter(page, /^Context window/);
    await expect(stop).toBeVisible();
    await qaScreenshot(page, "context-details-while-streaming");

    await expect(stop).toHaveCount(0, { timeout: 30_000 });
    await expect(details).toBeVisible();
    await qaScreenshot(page, "context-details-after-streaming");
  } finally {
    await session.cleanup();
  }
});

test("pointer hovering context details preserves composer focus", async ({ page, agent }) => {
  const usage = await scriptAgentUsage(page);
  await page.setViewportSize(DESKTOP);
  await openAgent(page, agent);
  const [claude] = claudeAndCodexReports();
  usage.answerNext([onPersonalLogin(claude)]);
  const input = composerLocator(page);
  await input.focus();
  await hoverContextWindowMeter(page);
  await expect(input).toBeFocused();
  await leaveContextWindowMeter(page);
  await expect(input).toBeFocused();
});

test("Find remains available after dismissing context details", async ({ page, agent }) => {
  const usage = await scriptAgentUsage(page);
  await page.setViewportSize(DESKTOP);
  await openAgent(page, agent);
  const [claude] = claudeAndCodexReports();
  usage.answerNext([onPersonalLogin(claude)]);
  const meter = page.getByTestId("context-window-meter");
  const trigger = page.getByRole("button", {
    name: (await meter.getAttribute("aria-label"))!,
    exact: true,
  });
  await trigger.focus();
  await expect(contextWindowDetails(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(contextWindowDetails(page)).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await page.keyboard.press("ControlOrMeta+f");
  await expect(page.getByRole("textbox", { name: "Find in pane", exact: true })).toBeFocused();
});

test("switching agent tabs closes an open context window hover card", async ({ page }) => {
  test.setTimeout(180_000);
  await page.setViewportSize(DESKTOP);
  const first = await seedMockAgentWorkspace({
    repoPrefix: "context-window-tabs-",
    title: "First agent",
    initialPrompt: "emit 32000 byte file agent stream payload",
  });
  try {
    const second = await first.client.createAgent({
      provider: "mock",
      cwd: first.cwd,
      workspaceId: first.workspaceId,
      title: "Second agent",
      modeId: "load-test",
      model: "e2e-fast-stream",
      initialPrompt: "emit 64000 byte file agent stream payload",
    });
    await openAgent(page, first);
    const firstTabTestId = `workspace-tab-agent_${first.agentId}`;
    const secondTabTestId = `workspace-tab-agent_${second.id}`;
    const firstTab = page.getByTestId(firstTabTestId).first();
    const secondTab = page.getByTestId(secondTabTestId).first();
    await expect(firstTab).toHaveAttribute("aria-selected", "true");
    await expect(secondTab).toBeVisible();
    await expect(
      page.getByRole("img", { name: "Context window 25% used", exact: true }),
    ).toBeVisible({ timeout: 30_000 });

    // Warm the second tab so both agent chats remain mounted in the retained tab deck.
    await page.keyboard.press("Alt+Shift+BracketRight");
    await expect(secondTab).toHaveAttribute("aria-selected", "true");
    await expect(
      page.getByRole("img", { name: "Context window 50% used", exact: true }),
    ).toBeVisible({ timeout: 30_000 });
    await page.keyboard.press("Alt+Shift+BracketLeft");
    await expect(firstTab).toHaveAttribute("aria-selected", "true");

    await test.step("switching away while pointing at the open card closes it before the next tab paints", async () => {
      const recording = await recordTabSwitchFrames(page, { firstTabTestId, secondTabTestId });
      const firstCard = await hoverContextWindowMeter(page, "Context window 25% used");
      await expect(firstCard.getByText("25% used", { exact: true })).toBeVisible();
      await moveOntoContextWindowDetails(page, firstCard);
      await recording.waitForUsage("first", "25% used");

      await page.keyboard.press("Alt+Shift+BracketRight");
      await expect(secondTab).toHaveAttribute("aria-selected", "true");
      await expect(contextWindowDetails(page)).toHaveCount(0);

      const secondCard = await hoverContextWindowMeter(page, "Context window 50% used");
      await expect(contextWindowDetails(page)).toHaveCount(1);
      await expect(secondCard.getByText("50% used", { exact: true })).toBeVisible();
      await expect(secondCard.getByText("25% used", { exact: true })).toHaveCount(0);
      await recording.waitForUsage("second", "50% used");
      await qaScreenshot(page, "hover-card-switched-tabs");
      const frames = await recording.stop();

      expect(frames.some((frame) => frameShowsUsage(frame, "first", "25% used"))).toBe(true);
      expect(frames.some((frame) => frameShowsUsage(frame, "second", "50% used"))).toBe(true);
      expect(frames.filter((frame) => frame.cards.length > 1)).toEqual([]);
      expect(frames.filter((frame) => frameShowsUsage(frame, "second", "25% used"))).toEqual([]);
      await leaveContextWindowMeter(page);
    });

    await test.step("switching tabs with the pointer kept over the meter replaces the card without overlap", async () => {
      await page.keyboard.press("Alt+Shift+BracketLeft");
      await expect(firstTab).toHaveAttribute("aria-selected", "true");
      const recording = await recordTabSwitchFrames(page, { firstTabTestId, secondTabTestId });
      const firstCard = await hoverContextWindowMeter(page, "Context window 25% used");
      await expect(firstCard.getByText("25% used", { exact: true })).toBeVisible();
      await recording.waitForUsage("first", "25% used");

      await page.keyboard.press("Alt+Shift+BracketRight");
      await expect(secondTab).toHaveAttribute("aria-selected", "true");
      await expect(contextWindowDetails(page)).toHaveCount(1);
      await expect(contextWindowDetails(page).getByText("50% used", { exact: true })).toBeVisible();
      await expect(contextWindowDetails(page).getByText("25% used", { exact: true })).toHaveCount(
        0,
      );
      await recording.waitForUsage("second", "50% used");
      const frames = await recording.stop();
      await leaveContextWindowMeter(page);

      expect(frames.some((frame) => frameShowsUsage(frame, "first", "25% used"))).toBe(true);
      expect(frames.some((frame) => frameShowsUsage(frame, "second", "50% used"))).toBe(true);
      expect(frames.filter((frame) => frame.cards.length > 1)).toEqual([]);
      expect(frames.filter((frame) => frameShowsUsage(frame, "second", "25% used"))).toEqual([]);
    });

    await test.step("keyboard-focused details close on tab switch, stay closed on return, and reopen with Enter", async () => {
      await page.keyboard.press("Alt+Shift+BracketLeft");
      await expect(firstTab).toHaveAttribute("aria-selected", "true");
      const firstTrigger = page.getByRole("button", {
        name: "Context window 25% used",
        exact: true,
      });
      await firstTrigger.focus();
      await expect(contextWindowDetails(page)).toHaveCount(1);
      await expect(contextWindowDetails(page).getByText("25% used", { exact: true })).toBeVisible();

      await page.keyboard.press("Alt+Shift+BracketRight");
      await expect(secondTab).toHaveAttribute("aria-selected", "true");
      await expect(contextWindowDetails(page)).toHaveCount(0);

      await page.keyboard.press("Alt+Shift+BracketLeft");
      await expect(firstTab).toHaveAttribute("aria-selected", "true");
      await expect(contextWindowDetails(page)).toHaveCount(0);

      await firstTrigger.focus();
      await expect(contextWindowDetails(page)).toHaveCount(1);
      await page.keyboard.press("Escape");
      await expect(contextWindowDetails(page)).toHaveCount(0);
      await expect(firstTrigger).toBeFocused();

      await firstTrigger.press("Enter");
      await expect(contextWindowDetails(page)).toHaveCount(1);
      await expect(contextWindowDetails(page).getByText("25% used", { exact: true })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(contextWindowDetails(page)).toHaveCount(0);
      await expect(firstTrigger).toBeFocused();
    });
  } finally {
    await first.cleanup();
  }
});

test("switching agent tabs during the 100 ms close grace period closes the hover card and keeps it closed on return", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.setViewportSize(DESKTOP);
  await page.clock.install({ time: Date.now() });
  const first = await seedMockAgentWorkspace({
    repoPrefix: "context-window-grace-",
    title: "First agent",
    initialPrompt: "emit 32000 byte file agent stream payload",
  });
  try {
    const second = await first.client.createAgent({
      provider: "mock",
      cwd: first.cwd,
      workspaceId: first.workspaceId,
      title: "Second agent",
      modeId: "load-test",
      model: "e2e-fast-stream",
      initialPrompt: "emit 64000 byte file agent stream payload",
    });
    await openAgent(page, first);
    const firstTab = page.getByTestId(`workspace-tab-agent_${first.agentId}`).first();
    const secondTab = page.getByTestId(`workspace-tab-agent_${second.id}`).first();
    await expect(firstTab).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Alt+Shift+BracketRight");
    await expect(secondTab).toHaveAttribute("aria-selected", "true");
    await expect(
      page.getByRole("img", { name: "Context window 50% used", exact: true }),
    ).toBeVisible({ timeout: 30_000 });

    const secondCard = await hoverContextWindowMeter(page, "Context window 50% used");
    await expect(secondCard.getByText("50% used", { exact: true })).toBeVisible();

    // The installed clock advances between protocol calls; pause well ahead of round-trip latency.
    const now = await page.evaluate(() => Date.now());
    await page.clock.pauseAt(now + 60_000);
    await page.mouse.move(0, 0);
    await page.clock.runFor(50);
    await expect(contextWindowDetails(page)).toHaveCount(1);

    await page.keyboard.press("Alt+Shift+BracketLeft");
    await expect(firstTab).toHaveAttribute("aria-selected", "true");
    await expect(contextWindowDetails(page)).toHaveCount(0);

    await page.clock.runFor(150);
    await expect(contextWindowDetails(page)).toHaveCount(0);

    await page.keyboard.press("Alt+Shift+BracketRight");
    await expect(secondTab).toHaveAttribute("aria-selected", "true");
    await expect(contextWindowDetails(page)).toHaveCount(0);
  } finally {
    await first.cleanup();
  }
});

/**
 * Presents desktop browser surfaces the way the Electron app does: a body-level host on the
 * browser plane, painted above app content, with one surface per presented browser pane.
 */
async function presentBrowserSurfaces(
  page: Page,
  surfaces: { left: number; right: number }[],
): Promise<void> {
  await page.evaluate(
    ({ bounds, browserPlane }) => {
      const host = document.createElement("div");
      host.id = "paseo-browser-resident-webviews";
      Object.assign(host.style, {
        position: "fixed",
        inset: "0",
        zIndex: String(browserPlane),
        pointerEvents: "none",
      });
      bounds.forEach(({ left, right }, index) => {
        const surface = document.createElement("div");
        surface.setAttribute("data-paseo-browser-surface", `fixture-browser-${index}`);
        surface.setAttribute("aria-hidden", "false");
        Object.assign(surface.style, {
          position: "fixed",
          left: `${left}px`,
          top: "0",
          width: `${right - left}px`,
          height: "100vh",
          background: "rgb(128, 128, 128)",
          pointerEvents: "auto",
        });
        host.appendChild(surface);
      });
      document.body.appendChild(host);
    },
    { bounds: surfaces, browserPlane: WEB_SURFACE_PLANE.browser },
  );
}

/** Opens the agent with a usage report, so the details card takes its full usage width. */
async function openAgentWithUsage(page: Page, agent: MockAgentSession) {
  const [claude] = claudeAndCodexReports();
  await installUsageReportsFixture(page, {
    lists: [[onPersonalLogin(claude)]],
  });
  await page.setViewportSize(DESKTOP);
  await openAgent(page, agent);
}

async function elementBox(element: Locator) {
  const box = await element.boundingBox();
  if (!box) throw new Error("Expected an element on screen.");
  return box;
}

async function presentBrowsersAroundTrigger(page: Page, trigger: Locator) {
  await expect(trigger).toBeVisible();
  const bounds = await elementBox(trigger);
  // Keep the hover point exposed even for Turn stats, which aligns to the trigger's start.
  const center = bounds.x + bounds.width / 2;
  const left = Math.floor(center - 5);
  const right = Math.ceil(center + 80);
  await presentBrowserSurfaces(page, [
    { left: 0, right: left },
    { left: right, right: DESKTOP.width },
  ]);
  return { left, right };
}

async function expectCardAboveBrowsers(card: Locator, gap: { left: number; right: number }) {
  await expect
    .poll(() =>
      card.evaluate((element, bounds) => {
        const box = element.getBoundingClientRect();
        const y = box.top + box.height / 2;
        return (
          box.left + 2 < bounds.left &&
          box.right - 2 > bounds.right &&
          [box.left + 2, box.right - 2].every((x) =>
            element.contains(document.elementFromPoint(x, y)),
          )
        );
      }, gap),
    )
    .toBe(true);
  await card.hover();
  await expect(card).toBeVisible();
}

test("context details paint above two browser panes", async ({ page, agent }) => {
  await openAgentWithUsage(page, agent);
  const gap = await presentBrowsersAroundTrigger(
    page,
    page.getByRole("img", { name: /^Context window/ }),
  );
  const details = await hoverContextWindowMeter(page);
  await expectCardAboveBrowsers(details, gap);
  await details.getByRole("button", { name: "Refresh Claude" }).hover();
  await expect(details).toBeVisible();
});

test("turn stats paint above two browser panes", async ({ page }) => {
  const session = await seedMockAgentWorkspace({
    repoPrefix: "turn-stats-between-browsers-",
    title: "Turn stats beside browsers",
    initialPrompt: "emit 4 tool agent stream updates",
  });
  try {
    await session.client.waitForFinish(session.agentId, 15_000);
    await page.setViewportSize(DESKTOP);
    await openAgent(page, session);

    const trigger = page.getByRole("button", { name: "Turn stats", exact: true }).last();
    const gap = await presentBrowsersAroundTrigger(page, trigger);
    await trigger.hover();
    const card = page.getByRole("dialog", { name: "Turn stats" });
    await expect(card).toBeVisible();
    await expectCardAboveBrowsers(card, gap);
  } finally {
    await session.cleanup();
  }
});

async function switchWorkspaceBesideBrowser(page: Page, workspaceId: string): Promise<void> {
  const workspaceKey = `${getServerId()}:${workspaceId}`;
  const row = page.getByTestId(`sidebar-workspace-row-${workspaceKey}`);
  const box = await elementBox(row);
  await presentBrowserSurfaces(page, [{ left: box.x + box.width + 4, right: DESKTOP.width }]);
  await row.hover();
  await expect(page.getByRole("menu", { name: "Workspace scripts" })).toBeVisible();
  await row.click({ timeout: 5000 });
  await expect(page.getByTestId(`workspace-deck-entry-${workspaceKey}`)).toBeVisible();
}

test("a workspace row stays clickable beside a desktop browser pane", async ({ page, agent }) => {
  const target = await seedWorkspace({
    repoPrefix: "workspace-beside-browser-",
  });
  try {
    await page.setViewportSize(DESKTOP);
    await openAgent(page, agent);
    await switchWorkspaceBesideBrowser(page, target.workspaceId);
  } finally {
    await target.cleanup();
  }
});
