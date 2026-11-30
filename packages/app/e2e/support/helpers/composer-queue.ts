import { expect, type Browser, type Locator, type Page } from "@playwright/test";
import { hideDeveloperToasts } from "../developer-ui.mjs";
import { expectComposerDraft, fillComposerDraft, sendDraftToQueue } from "./composer";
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
