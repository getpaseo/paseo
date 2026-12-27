import { expect, type Page } from "@playwright/test";
import { scrollAgentChatToBottom } from "./agent-bottom-anchor";
import { getE2EDaemonPort } from "./daemon-port";
import { parseWsJsonFrame } from "./ws-frames";

type WebSocketMessage = string | Buffer;

interface SessionMessage {
  type?: unknown;
  payload?: unknown;
}

interface ForkContextResponsePayload {
  attachment?: { text?: unknown } | null;
}

function readSessionMessage(message: WebSocketMessage): SessionMessage | null {
  const envelope = parseWsJsonFrame<{ type?: unknown; message?: SessionMessage }>(message);
  if (!envelope) return null;
  return envelope.type === "session" ? (envelope.message ?? null) : envelope;
}

export function observeForkAttachment(page: Page): {
  waitForText: () => Promise<string>;
} {
  const attachmentTexts: string[] = [];
  const daemonPortMarker = `:${getE2EDaemonPort()}`;

  page.on("websocket", (socket) => {
    if (!socket.url().includes(daemonPortMarker)) return;
    socket.on("framereceived", ({ payload }) => {
      const message = readSessionMessage(payload);
      if (message?.type === "agent.fork_context.response") {
        const response = (message.payload ?? {}) as ForkContextResponsePayload;
        attachmentTexts.push(String(response.attachment?.text ?? ""));
      }
    });
  });

  return {
    async waitForText() {
      await expect.poll(() => attachmentTexts.length, { timeout: 30_000 }).toBeGreaterThan(0);
      const text = attachmentTexts.at(-1);
      if (text === undefined) {
        throw new Error("Expected a chat history attachment from the fork");
      }
      return text;
    },
  };
}

function inFlightTurn(page: Page) {
  return page.getByTestId("turn-working-indicator");
}

/**
 * Presses a fork trigger until its menu shows. A layout shift between the press and the release
 * can move the trigger away from the pointer, so the press opens nothing, and the next press
 * lands on the trigger where it is now.
 */
async function openForkMenu(page: Page, trigger: ReturnType<Page["getByRole"]>): Promise<void> {
  const forkInNewTab = page.getByRole("menuitem", { name: "Fork in a new tab" });
  await expect(async () => {
    await trigger.click({ timeout: 5_000 });
    await expect(forkInNewTab).toBeVisible({ timeout: 5_000 });
  }).toPass({ timeout: 30_000 });
}

export async function openMostRecentAssistantForkMenu(page: Page): Promise<void> {
  await expect
    .poll(
      async () => {
        await scrollAgentChatToBottom(page);
        return page.getByRole("button", { name: "Fork chat" }).count();
      },
      { timeout: 30_000 },
    )
    .toBeGreaterThan(0);
  const trigger = page.getByRole("button", { name: "Fork chat" }).last();
  await expect(trigger).toBeVisible({ timeout: 30_000 });
  await openForkMenu(page, trigger);
}

export async function forkMostRecentAssistantTurnToNewTab(page: Page): Promise<void> {
  await openMostRecentAssistantForkMenu(page);
  await page.getByRole("menuitem", { name: "Fork in a new tab" }).click();
}

/** The fork menu only appears once a turn completes: the in-flight footer has no fork trigger. */
export async function expectNoInFlightFork(page: Page): Promise<void> {
  await expect(inFlightTurn(page)).toBeVisible({ timeout: 30_000 });
  await expect(inFlightTurn(page).getByRole("button", { name: "Fork chat" })).toHaveCount(0);
}

export async function forkMostRecentAssistantTurnToNewWorkspace(page: Page): Promise<void> {
  await openMostRecentAssistantForkMenu(page);
  await page.getByRole("menuitem", { name: "Fork in a new workspace" }).click();
}

/**
 * A fork shows the conversation it inherits inline, closed by the "Continue from chat" divider,
 * with no chat history attachment in the composer or on sent messages.
 */
export async function expectInlineForkHistory(page: Page, inheritedText?: string): Promise<void> {
  // Background tabs stay mounted but hidden, so only the visible chat counts.
  const marker = page.getByTestId("fork-continue-marker").filter({ visible: true }).last();
  await expect(marker).toBeVisible({ timeout: 30_000 });
  await expect(marker).toContainText("Continue from chat");
  if (inheritedText) {
    await expect(
      page.getByText(inheritedText, { exact: true }).filter({ visible: true }).first(),
    ).toBeVisible();
  }
  await expect(page.getByRole("button", { name: "Open chat history attachment" })).toHaveCount(0);
  await expect(page.getByTestId("user-message").filter({ hasText: "Chat history" })).toHaveCount(0);
}

export async function expectLiveAssistantText(page: Page, text: string): Promise<void> {
  await expect(inFlightTurn(page)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("assistant-message").last()).toContainText(text, {
    timeout: 60_000,
  });
}
