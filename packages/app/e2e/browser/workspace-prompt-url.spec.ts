import type { Page } from "@playwright/test";
import { buildHostWorkspaceRoute } from "@/utils/host-routes";
import { expect, test } from "../support/fixtures";
import {
  chatOutlineRail,
  clickChatOutlineListPrompt,
  disableChatOutline,
  expectNoChatOutline,
} from "../support/helpers/chat-outline";
import { getServerId } from "../support/helpers/server-id";
import {
  expectTimelinePromptLandedBelowTop,
  expectTimelinePromptVisible,
  openAgentTimeline,
  seedLongMockAgentTimeline,
  type LongTimelineAgent,
} from "../support/helpers/timeline-pagination";

// Wide enough for the outline rail; see chat-outline.spec.ts.
const WIDE_VIEWPORT = { width: 1440, height: 900 };
const TURNS = 50;
// Older than the initial tail page, so reaching it loads a window.
const UNLOADED_TURN = 10;

function promptLink(agent: LongTimelineAgent, seq: number): string {
  const route = buildHostWorkspaceRoute(getServerId(), agent.workspaceId);
  return `${route}?agent=${agent.agentId}&prompt=${seq}`;
}

function promptInAddressBar(page: Page): string | null {
  return new URL(page.url()).searchParams.get("prompt");
}

async function expectPromptInAddressBar(page: Page, seq: number | null): Promise<void> {
  await expect
    .poll(() => promptInAddressBar(page), { timeout: 15_000 })
    .toBe(seq === null ? null : String(seq));
}

/** A long conversation's rail opens a list; its rows count prompts from one. */
async function clickOutlinePrompt(page: Page, index: number): Promise<void> {
  await clickChatOutlineListPrompt(page, index + 1, TURNS);
}

async function scrollTimelineUp(page: Page): Promise<void> {
  await page.locator('[data-testid="agent-chat-scroll"]:visible').first().hover();
  await page.mouse.wheel(0, -900);
}

test.describe("Workspace prompt URL", () => {
  let agent: LongTimelineAgent;
  let seqs: number[];

  test.beforeAll(async () => {
    test.setTimeout(120_000);
    agent = await seedLongMockAgentTimeline({ turns: TURNS });
    const index = await agent.client.listAgentTimelinePrompts(agent.agentId);
    seqs = index.prompts.map((prompt) => prompt.seq);
    expect(seqs).toHaveLength(TURNS);
  });

  test.afterAll(async () => {
    await agent.cleanup();
  });

  test.beforeEach(async ({ page }) => {
    await page.setViewportSize(WIDE_VIEWPORT);
    await openAgentTimeline(page, agent);
    await expect(chatOutlineRail(page)).toBeVisible();
  });

  test("clicking a prompt in the outline names it, and returning to the end drops it", async ({
    page,
  }) => {
    await expectPromptInAddressBar(page, null);

    await clickOutlinePrompt(page, UNLOADED_TURN);
    await expectTimelinePromptLandedBelowTop(page, agent.prompts[UNLOADED_TURN]);
    await expectPromptInAddressBar(page, seqs[UNLOADED_TURN]);

    await page.getByTestId("scroll-to-bottom-button").filter({ visible: true }).first().click();
    await expectTimelinePromptVisible(page, agent.newestPrompt);
    await expectPromptInAddressBar(page, null);
  });

  test("a prompt link lands on its prompt and survives a reload", async ({ page }) => {
    await page.goto(promptLink(agent, seqs[UNLOADED_TURN]));
    await expectTimelinePromptLandedBelowTop(page, agent.prompts[UNLOADED_TURN]);
    await expectPromptInAddressBar(page, seqs[UNLOADED_TURN]);

    await page.reload();
    await expectTimelinePromptLandedBelowTop(page, agent.prompts[UNLOADED_TURN]);
    await expectPromptInAddressBar(page, seqs[UNLOADED_TURN]);
  });

  test("with the outline off, a link still lands and scrolling names the prompt read", async ({
    page,
  }) => {
    await disableChatOutline(page);
    await page.goto(promptLink(agent, seqs[UNLOADED_TURN]));
    await expectNoChatOutline(page);
    await expectTimelinePromptLandedBelowTop(page, agent.prompts[UNLOADED_TURN]);
    await expectPromptInAddressBar(page, seqs[UNLOADED_TURN]);

    await scrollTimelineUp(page);

    await expect
      .poll(() => Number(promptInAddressBar(page) ?? Number.NaN), { timeout: 15_000 })
      .toBeLessThan(seqs[UNLOADED_TURN]);
  });
});
