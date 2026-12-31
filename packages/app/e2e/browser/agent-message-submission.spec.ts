import { approveClientPluginsInUi } from "../support/helpers/plugin-execution-approval";
import { withDirectoryPlugin } from "../support/helpers/plugin-timeline";
import type { Locator, Page } from "@playwright/test";
import { expect, test as baseTest } from "../support/fixtures";
import {
  awaitToolCall,
  expectAgentIdle,
  expectAgentReadyToInterrupt,
  expectAgentSurfacesIdle,
  expectInlineWorkingIndicator,
  expectRunningAgentChrome,
  expectVisibleAgentSurfacesIdle,
} from "../support/helpers/agent-stream";
import { gateNextAgentMessage } from "../support/helpers/agent-message-gate";
import {
  attachImageFromMenu,
  expectComposerText,
  expectComposerEditable,
  expectAttachmentPill,
  expectComposerVisible,
  cancelAgent,
  composerLocator,
  configureComposerInterruptSend,
  expectQueuedMessageButton,
  fillComposerDraft,
  holdSendButton,
  sendDraftToQueue,
  startRunningMockAgent,
  submitMessage,
  exposeComposerToPage,
} from "../support/helpers/composer";
import {
  openAgentRoute,
  seedMockAgentWorkspace,
  waitForMockAgentRunning,
} from "../support/helpers/mock-agent";
import { seedWorkspace } from "../support/helpers/seed-client";
import {
  createAgentTabFromMenu,
  waitForWorkspaceTabsVisible,
} from "../support/helpers/workspace-tabs";
import { getServerId } from "../support/helpers/server-id";
import { openSettingsSection } from "../support/helpers/settings";
import { buildHostWorkspaceRoute } from "@/utils/host-routes";
import { WORKSPACE_DECK_MAX_MOUNTED_WORKSPACES } from "@/screens/workspace/workspace-deck-retention";
import { delayBrowserAgentCreatedStatus } from "../support/helpers/new-workspace";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import { gotoAppShell, openSettings, selectModel } from "../support/helpers/app";
import { observeTimelineSubscriptions } from "../support/helpers/timeline-delivery";
import { rememberTimelineRequestCounts } from "../support/helpers/timeline-resume";
import {
  recordPanelToasts,
  switchWorkspaceViaSidebar,
  waitForWorkspaceInSidebar,
  workspaceDeckEntryLocator,
} from "../support/helpers/workspace-ui";
import { expectWorkspaceTabVisible } from "../support/helpers/archive-tab";
import { expectInFlightForkAvailable } from "../support/helpers/assistant-fork";
import {
  scrollTimelineToNewestLoadedEdge,
  userScrollsTimelineToHistoryStart,
  scrollTimelineUntilOlderHistoryIsReachable,
} from "../support/helpers/timeline-pagination";
import {
  appendSettledTimelineTurns,
  createSettledMockAgent,
  createSmallAssistantPng,
  emitSettledAssistantImage,
  expectAssistantImageRendered,
} from "../support/helpers/assistant-images";

const IMAGE = {
  name: "message-submission.png",
  mimeType: "image/png",
  buffer: Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  ),
};

interface SubmissionScenario {
  existingPrompt: string;
}

interface DraftCreateScenario {
  workspaceId: string;
  agentCreatedDelay: Awaited<ReturnType<typeof delayBrowserAgentCreatedStatus>>;
}

interface RejectionScenario {
  agent: Awaited<ReturnType<typeof seedMockAgentWorkspace>>;
  errorMessage: string;
}

interface UnrelatedRunningScenario {
  gate: Awaited<ReturnType<typeof gateNextAgentMessage>>;
  agent: Awaited<ReturnType<typeof seedMockAgentWorkspace>>;
}

const test = baseTest.extend<{
  submissionScenario: SubmissionScenario;
  draftCreateScenario: DraftCreateScenario;
  rejectionScenario: RejectionScenario;
  unrelatedRunningScenario: UnrelatedRunningScenario;
}>({
  submissionScenario: async ({ page }, provide, testInfo) => {
    await page.setViewportSize({ width: 1280, height: 960 });
    const workspace = await seedWorkspace({
      repoPrefix: `message-submission-layout-${testInfo.workerIndex}-`,
    });
    try {
      const agent = await createSettledMockAgent(workspace, "Message submission layout regression");
      await appendSettledTimelineTurns(workspace.client, agent, 80);
      const image = await createSmallAssistantPng(workspace, {
        alt: "Existing timeline image",
        fileName: "existing-timeline.png",
      });
      await emitSettledAssistantImage(workspace.client, agent, image);
      await openAgentRoute(page, { workspaceId: agent.workspaceId, agentId: agent.id });
      await expectComposerVisible(page);
      await expectAgentIdle(page);
      const oldestPrompt = "image-history-turn-0: emit 1 coalesced agent stream updates";
      await scrollTimelineUntilOlderHistoryIsReachable(page, oldestPrompt);
      await scrollTimelineToNewestLoadedEdge(page);
      await expectAssistantImageRendered(page, image);
      await provide({
        existingPrompt:
          "Emit settled assistant image Markdown: ![Existing timeline image](existing-timeline.png)",
      });
    } finally {
      await workspace.cleanup();
    }
  },
  draftCreateScenario: async ({ page }, provide, testInfo) => {
    const agentCreatedDelay = await delayBrowserAgentCreatedStatus(page);
    const workspace = await seedWorkspace({
      repoPrefix: `message-create-handoff-${testInfo.workerIndex}-`,
    });
    await provide({ workspaceId: workspace.workspaceId, agentCreatedDelay });
    agentCreatedDelay.release();
    await workspace.cleanup();
  },
  rejectionScenario: async ({ page }, provide, testInfo) => {
    const errorMessage = "Requested mock prompt rejection";
    const agent = await seedMockAgentWorkspace({
      repoPrefix: `message-rejection-${testInfo.workerIndex}-`,
      title: "Message rejection regression",
      model: "one-minute-stream",
      featureValues: { mockPromptRejections: 1 },
    });
    await openAgentRoute(page, { workspaceId: agent.workspaceId, agentId: agent.agentId });
    await expectComposerVisible(page);
    await expectAgentIdle(page);
    await provide({ errorMessage, agent });
    await agent.cleanup();
  },
  unrelatedRunningScenario: async ({ page }, provide, testInfo) => {
    const gate = await gateNextAgentMessage(page);
    const agent = await seedMockAgentWorkspace({
      repoPrefix: `unrelated-running-${testInfo.workerIndex}-`,
      title: "Unrelated running transition",
      model: "one-minute-stream",
    });
    await openAgentRoute(page, { workspaceId: agent.workspaceId, agentId: agent.agentId });
    await expectComposerVisible(page);
    await expectAgentIdle(page);
    await provide({ gate, agent });
    await agent.cleanup();
  },
});

async function submitMessageWithImage(page: Page, prompt: string): Promise<Locator> {
  await attachImageFromMenu(page, IMAGE);
  await expectAttachmentPill(page, "composer-image-attachment-pill");
  const composer = page.getByRole("textbox", { name: "Message agent..." }).first();
  await composer.fill(prompt);
  await exposeComposerToPage(page);
  await composer.press("Enter");
  const nextFrame = await composer.evaluate(
    (composerElement, submittedPrompt) =>
      new Promise<{
        rowPresent: boolean;
        workingPresent: boolean;
        composerValue: string | null;
        attachmentPresent: boolean;
      }>((resolve) => {
        requestAnimationFrame(() => {
          const rows = Array.from(document.querySelectorAll('[data-testid="user-message"]'));
          resolve({
            rowPresent: rows.some((row) => row.textContent?.includes(submittedPrompt)),
            workingPresent: Boolean(
              document.querySelector('[data-testid="turn-working-indicator"]'),
            ),
            composerValue: window.__readComposerText?.(composerElement) ?? null,
            attachmentPresent: Boolean(
              document.querySelector('[data-testid="composer-image-attachment-pill"]'),
            ),
          });
        });
      }),
    prompt,
  );
  expect(nextFrame).toEqual({
    rowPresent: true,
    workingPresent: true,
    composerValue: "",
    attachmentPresent: false,
  });
  return page.getByTestId("user-message").filter({ hasText: prompt }).last();
}

async function submitImageOnlyMessage(page: Page): Promise<Locator> {
  await attachImageFromMenu(page, IMAGE);
  await expectAttachmentPill(page, "composer-image-attachment-pill");
  await page.getByRole("textbox", { name: "Message agent..." }).first().press("Enter");
  const userMessage = page.getByTestId("user-message").last();
  await expect(userMessage).toBeVisible();
  await expect(userMessage.getByRole("button", { name: "Open image attachment" })).toBeVisible();
  return userMessage;
}

async function expectPendingSubmission(page: Page, userMessage: Locator): Promise<void> {
  await expect(userMessage).toBeVisible();
  await expect(page.getByTestId("turn-working-indicator")).toBeVisible();
  await expectComposerText(page, "");
  await expect(page.getByTestId("composer-image-attachment-pill")).toHaveCount(0);
  await expect(userMessage.getByTestId("user-message-timestamp")).toBeAttached();
  await expect(userMessage.getByTestId("user-message-trailing-row")).toHaveCSS("opacity", "0");
  await expect(userMessage).toHaveAttribute("aria-busy", "true");
  await expect(userMessage.getByRole("button", { name: "Open image attachment" })).toBeVisible();
}

async function beginTimelineRowStabilityCheck(
  page: Page,
  timelineRow: Locator,
): Promise<() => Promise<void>> {
  await expect(timelineRow).toBeVisible();
  await timelineRow.evaluate((initialRow) => {
    const state = {
      active: true,
      lastTop: initialRow.getBoundingClientRect().top,
      largestDownwardShift: 0,
      sawMissing: false,
      sawHidden: false,
    };
    const windowState = window as unknown as Record<string, unknown>;
    windowState.__messageSubmissionTimelineRowStability = state;
    const checkFrame = () => {
      if (!state.active) return;
      if (!initialRow.isConnected) {
        state.sawMissing = true;
        requestAnimationFrame(checkFrame);
        return;
      }
      if (!initialRow.checkVisibility({ opacityProperty: true, visibilityProperty: true })) {
        state.sawHidden = true;
      }
      const top = initialRow.getBoundingClientRect().top;
      state.largestDownwardShift = Math.max(state.largestDownwardShift, top - state.lastTop);
      state.lastTop = top;
      requestAnimationFrame(checkFrame);
    };
    requestAnimationFrame(checkFrame);
  });

  return async () => {
    const result = await page.evaluate(() => {
      const windowState = window as unknown as Record<string, unknown>;
      const state = windowState.__messageSubmissionTimelineRowStability as
        | {
            active: boolean;
            largestDownwardShift: number;
            sawMissing: boolean;
            sawHidden: boolean;
          }
        | undefined;
      if (!state) throw new Error("Timeline-row stability check was not started");
      state.active = false;
      delete windowState.__messageSubmissionTimelineRowStability;
      return {
        largestDownwardShift: state.largestDownwardShift,
        sawMissing: state.sawMissing,
        sawHidden: state.sawHidden,
      };
    });
    expect(result.sawMissing).toBe(false);
    expect(result.sawHidden).toBe(false);
    expect(result.largestDownwardShift).toBeLessThanOrEqual(2);
  };
}

async function submitMessageThatWillBeRejected(page: Page, prompt: string): Promise<void> {
  await attachImageFromMenu(page, IMAGE);
  await expectAttachmentPill(page, "composer-image-attachment-pill");
  const composer = page.getByRole("textbox", { name: "Message agent..." }).first();
  await composer.fill(prompt);
  await composer.press("Enter");
}

async function expectRejectedSubmissionRestored(
  page: Page,
  input: { prompt: string; errorMessage: string; preservesActiveTurn?: boolean },
): Promise<void> {
  await expect(page.getByRole("alert").filter({ hasText: input.errorMessage })).toBeVisible({
    timeout: 30_000,
  });
  await expectComposerText(page, input.prompt);
  await expectComposerEditable(page);
  await expectAttachmentPill(page, "composer-image-attachment-pill");
  if (input.preservesActiveTurn) {
    await expect(page.getByTestId("turn-working-indicator")).toBeVisible();
    return;
  }
  await expect(page.getByRole("button", { name: "Send message" })).toBeEnabled();
  await expect(page.getByTestId("turn-working-indicator")).toHaveCount(0);
}

async function retryRestoredSubmission(page: Page, prompt: string): Promise<void> {
  await page.getByRole("textbox", { name: "Message agent..." }).first().press("Enter");
  const attempts = page.getByTestId("user-message").filter({ hasText: prompt });
  await expect(attempts).toHaveCount(2);
  const userMessage = attempts.last();
  await expect(userMessage).toHaveAttribute("aria-busy", "false", { timeout: 30_000 });
  await expect(userMessage.getByRole("button", { name: "Open image attachment" })).toBeVisible();
  await expect(page.getByTestId("composer-image-attachment-pill")).toHaveCount(0);
}

async function expectRejectedPromptBeforeError(page: Page, prompt: string, errorMessage: string) {
  const messages = page.getByTestId("user-message").or(page.getByTestId("assistant-message"));
  await expect(messages).toHaveCount(2);
  await expect(messages.nth(0)).toContainText(prompt);
  await expect(messages.nth(1)).toContainText(`[System Error] ${errorMessage}`);
}

async function configureSteerInSettings(page: Page): Promise<void> {
  const modifier = process.platform === "darwin" ? "Meta" : "Control";
  await page.keyboard.press(`${modifier}+Comma`);
  await expect(page).toHaveURL(/\/settings\/general$/);
  await selectSteerInSettings(page);
}

async function selectSteerInSettings(page: Page): Promise<void> {
  await selectSendBehaviorInSettings(page, "Steer", "steer");
}

/** Steer is the default, so the interrupt path only gets exercised by opting back into it. */
async function configureInterruptInSettings(page: Page): Promise<void> {
  const modifier = process.platform === "darwin" ? "Meta" : "Control";
  await page.keyboard.press(`${modifier}+Comma`);
  await expect(page).toHaveURL(/\/settings\/general$/);
  await selectSendBehaviorInSettings(page, "Interrupt", "interrupt");
}

async function selectSendBehaviorInSettings(
  page: Page,
  behaviorLabel: string,
  stored: string,
): Promise<void> {
  await openSettingsSection(page, "chat");
  await page.getByRole("button", { name: /^Default send: / }).click();
  await page.getByRole("menuitem", { name: behaviorLabel, exact: true }).click();
  await expect
    .poll(async () => {
      const raw = await page.evaluate(() => localStorage.getItem("@paseo:app-settings"));
      return raw ? (JSON.parse(raw) as { sendBehavior?: unknown }).sendBehavior : null;
    })
    .toBe(stored);
}

async function replaySteeredSleepTurnInBrowser(
  page: Page,
  testInfo: { workerIndex: number },
  shape: "claude" | "codex",
): Promise<void> {
  const gate = await installDaemonWebSocketGate(page);
  gate.holdNextShellToolCall("completed");
  await gotoAppShell(page);
  await openSettings(page);
  await selectSteerInSettings(page);
  const agent = await startRunningMockAgent(page, {
    prefix: `steer-replay-${shape}-${testInfo.workerIndex}-`,
    model: "ten-second-stream",
    prompt: `Replay a ${shape}-shaped foreground shell tool call while the user steers this turn.`,
  });
  try {
    await expect(page.getByTestId("tool-call-badge").last()).toBeVisible({ timeout: 30_000 });
    await expectComposerVisible(page);
    await submitMessage(page, "hello");

    await expect(page.getByText("hello", { exact: true })).toHaveCount(1);
    await expect(page.getByRole("button", { name: /^Worked for/ })).toHaveCount(1);
    await expectInFlightForkAvailable(page);

    await gate.waitForHeldServerMessage();
    gate.releaseHeldServerMessage();
    await agent.client.waitForFinish(agent.agentId, 30_000);

    await expect(page.getByText("hello", { exact: true })).toHaveCount(1);
    await expect(page.getByRole("button", { name: /^Worked for/ })).toHaveCount(2);
    await expect(page.getByRole("button", { name: "Fork chat" }).last()).toBeVisible();
  } finally {
    gate.restore();
    await agent.cleanup();
  }
}

async function queueMessage(page: Page, prompt: string): Promise<void> {
  await fillComposerDraft(page, prompt);
  await sendDraftToQueue(page);
}

async function expectFailedSubmissionRestored(page: Page, prompt: string): Promise<void> {
  await expectComposerText(page, prompt);
  await expectComposerEditable(page);
  await expect(page.getByTestId("user-message").filter({ hasText: prompt })).toHaveCount(0);
}

async function expectInterruptedTurnOrderAfterReconnect(
  page: Page,
  testInfo: { workerIndex: number },
): Promise<void> {
  const gate = await installDaemonWebSocketGate(page);
  const agent = await seedMockAgentWorkspace({
    repoPrefix: `submission-reconnect-${testInfo.workerIndex}-`,
    title: "Submission reconnect ordering",
    model: "ten-second-stream",
  });
  const prompt = "Keep this prompt before its response.";
  try {
    await configureComposerInterruptSend(page);
    await openAgentRoute(page, { workspaceId: agent.workspaceId, agentId: agent.agentId });
    await expectComposerVisible(page);
    await agent.client.sendAgentMessage(agent.agentId, "Start the turn that will be interrupted.");
    await expect(page.getByRole("button", { name: /stop|cancel/i }).first()).toBeVisible();
    await expect(page.getByText("Cycle 1", { exact: true })).toBeVisible();
    gate.setAgentStreamSuppressed(true);
    await submitMessage(page, prompt);
    const promptRow = page.getByTestId("user-message").filter({ hasText: prompt });
    await expect(promptRow).toBeVisible();
    await gate.waitForServerMessage("send_agent_message_response");
    await gate.drop();
    await agent.client.waitForFinish(agent.agentId, 30_000);
    gate.setAgentStreamSuppressed(false);
    gate.forceNextTimelineEpochReset();
    gate.restoreFresh();
    await gate.waitForServerMessage("fetch_agent_timeline_response", 2);
    const response = page.getByText("(end of synthetic stream)", { exact: true }).last();
    await expect(promptRow).toBeVisible();
    await expect(response).toBeVisible();
    await expectRenderedBefore(promptRow, response);
  } finally {
    gate.restore();
    await agent.cleanup();
  }
}

async function visitEvictionWorkspaces(
  page: Page,
  agents: readonly { agentId: string; workspaceId: string }[],
): Promise<void> {
  const serverId = getServerId();
  for (const agent of agents) {
    await switchWorkspaceViaSidebar({ page, serverId, workspaceId: agent.workspaceId });
    await expectWorkspaceTabVisible(page, agent.agentId);
    await expectComposerVisible(page);
  }
}

async function expectHiddenStreamingSubmissionOrderAfterWorkspaceEviction(
  page: Page,
  testInfo: { workerIndex: number },
): Promise<void> {
  const subscriptions = observeTimelineSubscriptions(page);
  const gate = await installDaemonWebSocketGate(page);
  const target = await seedMockAgentWorkspace({
    repoPrefix: `submission-hidden-stream-${testInfo.workerIndex}-`,
    title: "Hidden streaming submission",
    model: "ten-second-stream",
  });
  const evictionAgents = await Promise.all(
    Array.from({ length: WORKSPACE_DECK_MAX_MOUNTED_WORKSPACES }, (_unused, index) =>
      seedMockAgentWorkspace({
        repoPrefix: `submission-workspace-eviction-${testInfo.workerIndex}-${index}-`,
        title: `Workspace eviction ${index + 1}.`,
      }),
    ),
  );
  const prompt = "Keep this hidden image prompt before its streaming output.";
  const targetDeckEntry = workspaceDeckEntryLocator(page, getServerId(), target.workspaceId);
  const openAgentIds = [target.agentId, ...evictionAgents.map((agent) => agent.agentId)];

  try {
    await openAgentRoute(page, target);
    await expectComposerVisible(page);
    // Open every chat before holding output. Adding chats replaces the timeline
    // subscription and retires the IDs stamped on already-buffered frames.
    await visitEvictionWorkspaces(page, evictionAgents);
    await subscriptions.waitForSubscribedAgents(openAgentIds);
    await switchWorkspaceViaSidebar({
      page,
      serverId: getServerId(),
      workspaceId: target.workspaceId,
    });
    await expectWorkspaceTabVisible(page, target.agentId);
    await expectComposerVisible(page);
    const subscriptionRequests = gate.getClientRequestCount(
      "agent.timeline.set_subscription.request",
    );

    const userMessageCount = gate.getAgentStreamItemCount("user_message");
    gate.setAgentStreamItemSuppressed("user_message", true);
    gate.holdNextAgentStreamEvent("turn_started");
    const promptRow = await submitMessageWithImage(page, prompt);
    await gate.waitForAgentStreamItem("user_message", userMessageCount + 1);
    await gate.waitForHeldAgentStreamEvent("turn_started");
    // Finish production before navigation so passing cannot depend on late
    // chunks arriving after the final workspace switch.
    await target.client.waitForFinish(target.agentId, 30_000);

    // Navigate inside the app: a document reload discards the retained deck and
    // adds startup history fetches, so it cannot prove eviction/resume behavior.
    await visitEvictionWorkspaces(page, evictionAgents);
    await expect(targetDeckEntry).toHaveCount(0);
    await subscriptions.waitForSubscribedAgents(openAgentIds);
    expect(gate.getClientRequestCount("agent.timeline.set_subscription.request")).toBe(
      subscriptionRequests,
    );
    const requestsBeforeRelease = rememberTimelineRequestCounts(gate, target.agentId);
    gate.releaseHeldAgentStreamEvent("turn_started");
    // The chat never saw the hidden prompt's live row, so the reply's first row is a gap.
    // The chat recovers the missing rows once, while its workspace is still evicted.
    await expect
      .poll(() => gate.getTimelineRequestCount("after", target.agentId))
      .toBe(requestsBeforeRelease.after + 1);
    await gate.waitForServerMessage(
      "fetch_agent_timeline_response",
      gate.getClientRequestCount("fetch_agent_timeline_request"),
    );
    const requestsBeforeReturn = rememberTimelineRequestCounts(gate, target.agentId);
    await waitForWorkspaceInSidebar(page, {
      serverId: getServerId(),
      workspaceId: target.workspaceId,
    });
    await switchWorkspaceViaSidebar({
      page,
      serverId: getServerId(),
      workspaceId: target.workspaceId,
    });
    await expectComposerVisible(page);
    await subscriptions.waitForSubscribedAgents(openAgentIds);

    const responseStart = page.getByText("Cycle 1", { exact: true });
    const response = page.getByText("(end of synthetic stream)", { exact: true }).last();
    await expect(promptRow).toBeVisible();
    await expect(responseStart).toBeVisible();
    await expect(response).toBeVisible();
    await expectRenderedBefore(promptRow, responseStart);
    await expectRenderedBefore(promptRow, response);
    // Open chats stay subscribed when their workspace view is evicted. Returning
    // uses that live timeline without another resume check or startup tail fetch.
    expect(rememberTimelineRequestCounts(gate, target.agentId)).toEqual(requestsBeforeReturn);
  } finally {
    gate.setAgentStreamItemSuppressed("user_message", false);
    gate.restore();
    await Promise.all([...evictionAgents.map((agent) => agent.cleanup()), target.cleanup()]);
  }
}

async function expectCompletedSubmissionClearsAfterMissedRunningTransition(
  page: Page,
  testInfo: { workerIndex: number },
): Promise<void> {
  const gate = await installDaemonWebSocketGate(page);
  const agent = await seedMockAgentWorkspace({
    repoPrefix: `submission-missed-running-${testInfo.workerIndex}-`,
    title: "Submission missed running transition",
    model: "e2e-fast-stream",
  });
  try {
    await openAgentRoute(page, { workspaceId: agent.workspaceId, agentId: agent.agentId });
    await expectComposerVisible(page);
    await expectAgentIdle(page);
    gate.holdNextClientRequest("send_agent_message_request");
    const userMessage = await submitImageOnlyMessage(page);
    await gate.waitForHeldClientRequest();
    gate.setServerMessageSuppressed("agent_status", true);
    gate.setServerMessageSuppressed("agent_update", true);
    gate.releaseHeldClientRequest();
    await gate.waitForServerMessage("send_agent_message_response");
    await expect(userMessage).toHaveAttribute("aria-busy", "false");
    await gate.drop();
    await agent.client.waitForFinish(agent.agentId, 30_000);
    gate.setServerMessageSuppressed("agent_status", false);
    gate.setServerMessageSuppressed("agent_update", false);
    gate.restoreFresh();
    await gate.waitForServerMessage("fetch_agent_timeline_response", 2);
    await expect(page.getByText("(end of synthetic stream)", { exact: true }).last()).toBeVisible();
    await expect(page.getByTestId("turn-working-indicator")).toHaveCount(0);
    await expect(userMessage).toHaveAttribute("aria-busy", "false");
  } finally {
    gate.restore();
    await agent.cleanup();
  }
}

async function expectProviderAcknowledgementBeforeRpcAcceptanceSettlesSubmission(
  page: Page,
  testInfo: { workerIndex: number },
): Promise<void> {
  const gate = await installDaemonWebSocketGate(page);
  const agent = await seedMockAgentWorkspace({
    repoPrefix: `submission-ack-before-rpc-${testInfo.workerIndex}-`,
    title: "Submission acknowledgement before RPC",
    model: "e2e-fast-stream",
  });
  const prompt = "Settle this provider-acknowledged submission.";
  try {
    await openAgentRoute(page, { workspaceId: agent.workspaceId, agentId: agent.agentId });
    await expectComposerVisible(page);
    await expectAgentIdle(page);
    gate.setServerMessageSuppressed("agent_status", true);
    gate.setServerMessageSuppressed("agent_update", true);
    gate.holdNextServerMessage("send_agent_message_response");
    const userMessage = await submitMessageWithImage(page, prompt);
    await gate.waitForHeldServerMessage();
    await gate.waitForAgentStreamItem("user_message");
    await gate.waitForAgentStreamEvent("turn_started");
    gate.releaseHeldServerMessage();
    await expect(userMessage).toHaveAttribute("aria-busy", "false");
    await gate.drop();
    await expectInlineWorkingIndicator(page);
    await expect(userMessage).toHaveAttribute("aria-busy", "false");

    await agent.client.waitForFinish(agent.agentId, 30_000);
    gate.setServerMessageSuppressed("agent_status", false);
    gate.setServerMessageSuppressed("agent_update", false);
    gate.restoreFresh();
    await expectVisibleAgentSurfacesIdle(page);
    await expect(userMessage).toHaveAttribute("aria-busy", "false");
  } finally {
    gate.restore();
    await agent.cleanup();
  }
}

async function expectLegacyAssistantStartsAfterInterruptedPrompt(
  page: Page,
  testInfo: { workerIndex: number },
): Promise<void> {
  const gate = await installDaemonWebSocketGate(page);
  const agent = await seedMockAgentWorkspace({
    repoPrefix: `submission-legacy-assistant-${testInfo.workerIndex}-`,
    title: "Legacy assistant interrupt boundary",
    model: "ten-second-stream",
  });
  const prompt = "Start the replacement answer after this prompt.";
  try {
    await configureComposerInterruptSend(page);
    await openAgentRoute(page, { workspaceId: agent.workspaceId, agentId: agent.agentId });
    await expectComposerVisible(page);
    await agent.client.sendAgentMessage(agent.agentId, "Start the interrupted answer.");
    await expect(page.getByText("Cycle 1", { exact: true })).toBeVisible();
    gate.setAssistantMessageIdsStripped(true);
    gate.setAgentStreamEventSuppressed("turn_canceled", true);
    await submitMessage(page, prompt);
    const promptRow = page.getByTestId("user-message").filter({ hasText: prompt });
    const replacementAnswer = page.getByText("(end of synthetic stream)", { exact: true }).last();
    await expect(promptRow).toBeVisible();
    await expect(replacementAnswer).toBeVisible({ timeout: 30_000 });
    await expectRenderedBefore(promptRow, replacementAnswer);
  } finally {
    gate.setAssistantMessageIdsStripped(false);
    gate.setAgentStreamEventSuppressed("turn_canceled", false);
    await agent.cleanup();
  }
}

async function expectStaleCanonicalPagePreservesNewerLiveOutput(
  page: Page,
  testInfo: { workerIndex: number },
): Promise<void> {
  const gate = await installDaemonWebSocketGate(page);
  const agent = await seedMockAgentWorkspace({
    repoPrefix: `submission-stale-canonical-${testInfo.workerIndex}-`,
    title: "Stale canonical page race",
    model: "one-minute-stream",
  });
  try {
    await openAgentRoute(page, { workspaceId: agent.workspaceId, agentId: agent.agentId });
    await expectComposerVisible(page);
    await agent.client.sendAgentMessage(agent.agentId, "End the snapshot at a tool call.");
    await awaitToolCall(page, "read");
    await page
      .getByRole("button", { name: /stop|cancel/i })
      .first()
      .click();
    await expectAgentIdle(page);

    gate.holdNextServerMessage("fetch_agent_timeline_response");
    gate.requestTimelineTail(agent.agentId);
    await gate.waitForHeldServerMessage();
    gate.truncateHeldTimelineAfterLast("tool_call");
    expect(gate.getHeldTimelineLastItemType()).toBe("tool_call");

    const nextPrompt = "Stream after the stale snapshot.";
    await agent.client.sendAgentMessage(agent.agentId, nextPrompt);
    const nextPromptRow = page.getByTestId("user-message").filter({ hasText: nextPrompt });
    const liveAssistant = nextPromptRow.locator(
      'xpath=following::*[@data-testid="assistant-message"][1]',
    );
    await expect(nextPromptRow).toBeVisible();
    await expect(liveAssistant).toContainText("Cycle 1");
    gate.releaseHeldServerMessage();
    await expect(liveAssistant).toContainText("Cycle 1");
  } finally {
    await agent.cleanup();
  }
}

async function expectCanonicalOrderWinsAcrossOverlappingClients(
  page: Page,
  testInfo: { workerIndex: number },
): Promise<void> {
  const gate = await installDaemonWebSocketGate(page);
  const agent = await seedMockAgentWorkspace({
    repoPrefix: `submission-cross-client-order-${testInfo.workerIndex}-`,
    title: "Cross-client submission order",
    model: "ten-second-stream",
  });
  const localPrompt = "Send this after the other client turn.";
  const remotePrompt = "Commit this other client turn first.";
  try {
    await openAgentRoute(page, { workspaceId: agent.workspaceId, agentId: agent.agentId });
    await expectComposerVisible(page);
    await expectAgentIdle(page);
    gate.holdNextClientRequest("send_agent_message_request");
    const localRow = await submitMessageWithImage(page, localPrompt);
    await gate.waitForHeldClientRequest();

    await agent.client.sendAgentMessage(agent.agentId, remotePrompt);
    await agent.client.waitForFinish(agent.agentId, 30_000);
    const remoteRow = page.getByTestId("user-message").filter({ hasText: remotePrompt });
    await expect(remoteRow).toBeVisible();

    const userMessageCount = gate.getAgentStreamItemCount("user_message");
    gate.releaseHeldClientRequest();
    await gate.waitForAgentStreamItem("user_message", userMessageCount + 1);
    await expect(localRow).toHaveAttribute("aria-busy", "false");
    await expect(localRow.getByRole("button", { name: "Open image attachment" })).toBeVisible();
    await expect
      .poll(async () => {
        const localElement = await localRow.elementHandle();
        if (!localElement) return false;
        return remoteRow.evaluate(
          (remoteElement, localNode) =>
            Boolean(
              remoteElement.compareDocumentPosition(localNode) & Node.DOCUMENT_POSITION_FOLLOWING,
            ),
          localElement,
        );
      })
      .toBe(true);
  } finally {
    gate.restore();
    await agent.cleanup();
  }
}

async function expectDaemonHandledSubmissionSurvivesReload(
  page: Page,
  testInfo: { workerIndex: number },
): Promise<void> {
  const agent = await seedMockAgentWorkspace({
    repoPrefix: `daemon-handled-submission-${testInfo.workerIndex}-`,
    title: "Daemon-handled submission",
  });
  const prompt = "/mock handled-command";
  try {
    await openAgentRoute(page, { workspaceId: agent.workspaceId, agentId: agent.agentId });
    await expectComposerVisible(page);
    await expectAgentIdle(page);
    await submitMessage(page, prompt);
    const command = page.getByTestId("user-message").filter({ hasText: prompt });
    await expect(command).toHaveAttribute("aria-busy", "false");
    await expect(page.getByText("Mock command handled", { exact: true })).toBeVisible();
    await expect(page.getByTestId("turn-working-indicator")).toHaveCount(0);

    await page.reload();
    await expectComposerVisible(page);
    await expect(command).toBeVisible();
    await expect(command).toHaveAttribute("aria-busy", "false");
    await expect(page.getByText("Mock command handled", { exact: true })).toBeVisible();
    await expect(page.getByTestId("turn-working-indicator")).toHaveCount(0);
  } finally {
    await agent.cleanup();
  }
}

async function expectOldHostSubmissionBehavior(
  page: Page,
  testInfo: { workerIndex: number },
): Promise<void> {
  const gate = await installDaemonWebSocketGate(page);
  gate.setCanonicalSubmittedPromptsStripped(true);
  const agent = await seedMockAgentWorkspace({
    repoPrefix: `old-host-submission-${testInfo.workerIndex}-`,
    title: "Old host submission",
  });
  const prompt = "/mock handled-command";
  try {
    await openAgentRoute(page, { workspaceId: agent.workspaceId, agentId: agent.agentId });
    await expectComposerVisible(page);
    await expectAgentIdle(page);
    gate.holdNextClientRequest("send_agent_message_request");
    const composer = page.getByRole("textbox", { name: "Message agent..." }).first();
    await composer.fill(prompt);
    await composer.press("Enter");
    const nextFrame = await composer.evaluate(
      (_, submittedPrompt) =>
        new Promise<{ rowPresent: boolean; ariaBusy: string | null; workingPresent: boolean }>(
          (resolve) => {
            requestAnimationFrame(() => {
              const row = Array.from(
                document.querySelectorAll('[data-testid="user-message"]'),
              ).find((candidate) => candidate.textContent?.includes(submittedPrompt));
              resolve({
                rowPresent: Boolean(row),
                ariaBusy: row?.getAttribute("aria-busy") ?? null,
                workingPresent: Boolean(
                  document.querySelector('[data-testid="turn-working-indicator"]'),
                ),
              });
            });
          },
        ),
      prompt,
    );
    expect(nextFrame).toEqual({ rowPresent: true, ariaBusy: "false", workingPresent: false });

    await gate.waitForHeldClientRequest();
    gate.releaseHeldClientRequest();
    const command = page.getByTestId("user-message").filter({ hasText: prompt });
    await expect(command).toHaveAttribute("aria-busy", "false");
    await expect(page.getByText("Mock command handled", { exact: true })).toBeVisible();
    await expect(page.getByTestId("turn-working-indicator")).toHaveCount(0);
  } finally {
    gate.restore();
    await agent.cleanup();
  }
}

async function expectRenderedBefore(first: Locator, second: Locator): Promise<void> {
  const secondElement = await second.elementHandle();
  if (!secondElement) throw new Error("Expected the second timeline item to be rendered");
  expect(
    await first.evaluate(
      (firstElement, secondNode) =>
        Boolean(
          firstElement.compareDocumentPosition(secondNode) & Node.DOCUMENT_POSITION_FOLLOWING,
        ),
      secondElement,
    ),
  ).toBe(true);
}

async function openWorkspaceDraft(page: Page, workspaceId: string): Promise<void> {
  await page.goto(buildHostWorkspaceRoute(getServerId(), workspaceId));
  await waitForWorkspaceTabsVisible(page);
  await createAgentTabFromMenu(page);
  await expectComposerVisible(page);
}

async function expectCreatedAgentHandoff(
  page: Page,
  prompt: string,
  userMessage: Locator,
): Promise<void> {
  await expect(page.getByTestId("turn-working-indicator")).toBeVisible();
  await expect(page.getByTestId(/^workspace-tab-agent_/).first()).toBeVisible({ timeout: 30_000 });
  await expect(userMessage).toHaveAttribute("aria-busy", "false", { timeout: 30_000 });
  await expect(page.getByTestId("turn-working-indicator")).toBeVisible();
  await expect(page.getByTestId("user-message").filter({ hasText: prompt })).toHaveCount(1);
  await expect(userMessage.getByRole("button", { name: "Open image attachment" })).toBeVisible();
}

interface DraftCreatePendingSubmission {
  prompt: string;
  userMessage: Locator;
}

async function beginDraftCreateSubmission(
  page: Page,
  scenario: DraftCreateScenario,
): Promise<DraftCreatePendingSubmission> {
  await openWorkspaceDraft(page, scenario.workspaceId);
  await selectModel(page, "one-minute-stream");
  const prompt = "Keep this row through create handoff.";
  const userMessage = await submitMessageWithImage(page, prompt);
  await scenario.agentCreatedDelay.waitForCreateRequest();
  await scenario.agentCreatedDelay.waitForDelayedCreatedStatus();
  await expectPendingSubmission(page, userMessage);
  return { prompt, userMessage };
}

async function completeDraftCreateSubmission(
  page: Page,
  scenario: DraftCreateScenario,
  pending: DraftCreatePendingSubmission,
): Promise<void> {
  scenario.agentCreatedDelay.release();
  await expectCreatedAgentHandoff(page, pending.prompt, pending.userMessage);
}

test.describe("Agent message submission", () => {
  test("settles an immediately interrupted first prompt", async ({ page }, testInfo) => {
    const workspace = await seedWorkspace({
      repoPrefix: `submission-immediate-interrupt-${testInfo.workerIndex}-`,
    });
    const prompt = "Withhold synthetic user message until interrupted.";
    try {
      await openWorkspaceDraft(page, workspace.workspaceId);
      await selectModel(page, "one-minute-stream");

      await submitMessage(page, prompt);
      await expectAgentReadyToInterrupt(page);
      await page.getByRole("button", { name: "Stop agent", exact: true }).click();

      const submittedPrompt = page.getByTestId("user-message").filter({ hasText: prompt });
      await expect(submittedPrompt).toHaveCount(1);
      await expect(submittedPrompt).toHaveAttribute("aria-busy", "false", { timeout: 30_000 });
      await expect(page.getByText("(end of synthetic stream)", { exact: true })).toHaveCount(0);
      await expectVisibleAgentSurfacesIdle(page);
      await expectComposerEditable(page);

      await page.reload();
      await expect(submittedPrompt).toHaveCount(1);
      await expect(submittedPrompt).toHaveAttribute("aria-busy", "false");
      await expectVisibleAgentSurfacesIdle(page);
      await expectComposerEditable(page);
    } finally {
      await workspace.cleanup();
    }
  });

  test("keeps canonical prompts through early echoes, reload, and later turns", async ({
    page,
  }, testInfo) => {
    const workspace = await seedWorkspace({
      repoPrefix: `submission-echo-before-accept-${testInfo.workerIndex}-`,
    });
    const prompt = "Emit synthetic user message before accepting turn.";
    try {
      await openWorkspaceDraft(page, workspace.workspaceId);
      await selectModel(page, "one-minute-stream");

      await submitMessage(page, prompt);
      await expectAgentReadyToInterrupt(page);
      await page.getByRole("button", { name: "Stop agent", exact: true }).click();
      await expectVisibleAgentSurfacesIdle(page);

      await page.reload();
      const submittedPrompt = page.getByTestId("user-message").filter({ hasText: prompt });
      await expect(submittedPrompt).toHaveCount(1);
      await expect(submittedPrompt).toHaveAttribute("aria-busy", "false");
      await expectVisibleAgentSurfacesIdle(page);
      for (const [index, nextPrompt] of [
        "emit 1 coalesced agent stream updates for the second turn.",
        "emit 1 coalesced agent stream updates for the third turn.",
      ].entries()) {
        await submitMessage(page, nextPrompt);
        await expect(page.getByText(nextPrompt, { exact: true })).toBeVisible();
        await expectVisibleAgentSurfacesIdle(page);
        await expectComposerEditable(page);
        await expect(page.getByTestId("user-message")).toHaveCount(index + 2);
      }
      await fillComposerDraft(page, "Keep this unsent draft.");
      await composerLocator(page).blur();
      await expect(page.getByTestId("user-message")).toHaveCount(3);
      await expectComposerEditable(page);
    } finally {
      await workspace.cleanup();
    }
  });

  test("enriches a visible prompt when the provider identity arrives later", async ({
    page,
  }, testInfo) => {
    const workspace = await seedWorkspace({
      repoPrefix: `submission-late-provider-identity-${testInfo.workerIndex}-`,
    });
    const prompt = "Delay synthetic user message by 2000ms.";
    try {
      await openWorkspaceDraft(page, workspace.workspaceId);
      await selectModel(page, "one-minute-stream");

      await submitMessage(page, prompt);
      const submittedPrompt = page.getByTestId("user-message").filter({ hasText: prompt });
      await expect(submittedPrompt).toHaveAttribute("aria-busy", "false", { timeout: 30_000 });

      await submittedPrompt.hover();
      await expect(submittedPrompt.getByTestId("rewind-menu-trigger")).toBeVisible({
        timeout: 5_000,
      });
      await expect(submittedPrompt).toHaveCount(1);
      await page.getByRole("button", { name: "Stop agent", exact: true }).click();
      await expectVisibleAgentSurfacesIdle(page);
    } finally {
      await workspace.cleanup();
    }
  });

  test("keeps one prompt when a delayed provider echo belongs to a large whole turn", async ({
    page,
  }, testInfo) => {
    const workspace = await seedWorkspace({
      repoPrefix: `submission-echo-past-tail-${testInfo.workerIndex}-`,
    });
    const prompt = "Emit 205 assistant messages before synthetic user message.";
    try {
      await openWorkspaceDraft(page, workspace.workspaceId);
      await selectModel(page, "one-minute-stream");

      await submitMessage(page, prompt);
      const submittedPrompt = page.getByTestId("user-message").filter({ hasText: prompt });
      // Wait for the turn to settle before scrolling back to the prompt: 205 assistant messages
      // can scroll the prompt out of LegendList's virtualized viewport before the delayed echo arrives.
      await expectVisibleAgentSurfacesIdle(page);
      await userScrollsTimelineToHistoryStart(page);
      await expect(submittedPrompt).toBeVisible();
      await expect(submittedPrompt).toHaveCount(1);
      await expect(submittedPrompt).toHaveAttribute("aria-busy", "false", { timeout: 30_000 });
      await page.reload();

      // The complete turn arrives on reload; scrolling mounts its oldest rows
      // without requiring another page or an increase in total content height.
      await userScrollsTimelineToHistoryStart(page);
      await expect(submittedPrompt).toBeVisible();
      await expect(submittedPrompt).toHaveCount(1);
      await expect(submittedPrompt).toHaveAttribute("aria-busy", "false");
    } finally {
      await workspace.cleanup();
    }
  });

  test("keeps one Stop action while submitting into a running agent", async ({ page }) => {
    const gate = await installDaemonWebSocketGate(page);
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "submission-running-action-",
      title: "Running submission action",
      model: "one-minute-stream",
    });
    try {
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);
      await submitMessage(page, "Keep running while the next prompt is submitted.");
      await expectAgentReadyToInterrupt(page);

      gate.holdNextClientRequest("send_agent_message_request");
      await fillComposerDraft(page, "Replace the running turn without duplicating its action.");
      await expect(page.getByRole("button", { name: "Send and steer", exact: true })).toHaveCount(
        1,
      );
      await expect(page.getByRole("button", { name: "Stop agent", exact: true })).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Interrupt agent", exact: true })).toHaveCount(
        0,
      );
      await composerLocator(page).press("Enter");
      await gate.waitForHeldClientRequest();

      await expect(page.getByRole("button", { name: "Stop agent", exact: true })).toHaveCount(1);
      await expect(page.getByRole("button", { name: "Interrupt agent", exact: true })).toHaveCount(
        0,
      );

      gate.releaseHeldClientRequest();
    } finally {
      gate.restore();
      await agent.cleanup();
    }
  });

  test("makes the next queued turn interruptible after cancellation settles", async ({ page }) => {
    const title = "Queued turn after interrupt";
    const secondPrompt = "Run the queued turn after interruption.";
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "submission-queued-after-interrupt-",
      title,
      model: "one-minute-stream",
    });
    try {
      const gate = await installDaemonWebSocketGate(page);
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);
      await submitMessage(page, "Keep running until the queued turn is ready.");
      await expectRunningAgentChrome(page, title);
      await queueMessage(page, secondPrompt);
      await expect(page.getByRole("button", { name: "Send queued message now" })).toBeVisible();

      gate.holdNextServerMessage("cancel_agent_response");
      await page.getByRole("button", { name: "Stop agent", exact: true }).click();
      await gate.waitForHeldServerMessage();
      await page.getByRole("button", { name: "Send queued message now" }).click();

      await expect(page.getByTestId("user-message").filter({ hasText: secondPrompt })).toHaveCount(
        1,
      );
      await expectRunningAgentChrome(page, title);
      await expectAgentReadyToInterrupt(page);

      gate.holdNextClientRequest("cancel_agent_request");
      await page.getByRole("button", { name: "Stop agent", exact: true }).click();
      await gate.waitForHeldClientRequest();
      await expect(
        page.getByRole("button", { name: "Canceling agent", exact: true }),
      ).toBeVisible();

      gate.releaseHeldServerMessage();
      await expect(
        page.getByRole("button", { name: "Canceling agent", exact: true }),
      ).toBeVisible();
      gate.releaseHeldClientRequest();
      await expectVisibleAgentSurfacesIdle(page);
    } finally {
      await agent.cleanup();
    }
  });

  test("shows every agent surface idle after interrupting a submitted turn", async ({ page }) => {
    const title = "Interrupted submission";
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "submission-interrupt-",
      title,
      model: "one-minute-stream",
    });
    try {
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);
      await submitMessage(page, "Interrupt this submitted turn.");
      await expectRunningAgentChrome(page, title);
      await waitForMockAgentRunning(agent);

      await cancelAgent(page);

      await expectAgentSurfacesIdle(page, title);
    } finally {
      await agent.cleanup();
    }
  });

  test("reconciles every agent surface when interrupt completion is missed", async ({ page }) => {
    const subscriptions = observeTimelineSubscriptions(page);
    const gate = await installDaemonWebSocketGate(page);
    const title = "Missed interrupt completion";
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "submission-missed-interrupt-",
      title,
      model: "one-minute-stream",
    });
    try {
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);
      // The daemon sends turn_canceled only to a subscribed client, and the composer accepts
      // input before the app subscribes.
      await subscriptions.waitForSubscribedAgents([agent.agentId], { match: "includes" });
      await submitMessage(page, "Interrupt without delivering the terminal event.");
      await expectRunningAgentChrome(page, title);
      await waitForMockAgentRunning(agent);
      gate.setAgentStreamEventSuppressed("turn_canceled", true);

      await cancelAgent(page);
      await gate.waitForAgentStreamEvent("turn_canceled");
      await agent.client.waitForFinish(agent.agentId, 30_000);

      await expectAgentSurfacesIdle(page, title);
    } finally {
      gate.setAgentStreamEventSuppressed("turn_canceled", false);
      await agent.cleanup();
    }
  });

  test("keeps layout stable when submitting to an agent with existing history", async ({
    page,
    submissionScenario,
  }) => {
    const prompt = "Hold this submission.";
    const composer = page.getByRole("textbox", { name: "Message agent..." }).first();
    await composer.fill(prompt);
    await expectComposerText(page, prompt);
    await expect(
      page.getByTestId("user-message").filter({ hasText: submissionScenario.existingPrompt }),
    ).toBeVisible();
    const finishTimelineRowStabilityCheck = await beginTimelineRowStabilityCheck(
      page,
      page.getByTestId("assistant-message").last(),
    );
    await composer.press("Enter");
    const userMessage = page.getByTestId("user-message").filter({ hasText: prompt }).last();
    await expect(userMessage).toBeVisible();
    await expect(
      page.getByTestId("assistant-message").filter({
        hasText: "I'll take a look at the scroll anchor behavior you described.",
      }),
    ).toBeVisible();
    await awaitToolCall(page, "Read");
    await finishTimelineRowStabilityCheck();
  });

  test("keeps the submitted row stable through draft create handoff", async ({
    page,
    draftCreateScenario,
  }) => {
    test.setTimeout(120_000);
    const toasts = await recordPanelToasts(page);
    const pending = await beginDraftCreateSubmission(page, draftCreateScenario);
    // The created agent takes over the draft's timeline: the same row stays mounted and painted.
    const finishTimelineRowStabilityCheck = await beginTimelineRowStabilityCheck(
      page,
      pending.userMessage,
    );
    await completeDraftCreateSubmission(page, draftCreateScenario, pending);
    await finishTimelineRowStabilityCheck();
    // A chat this client just created is current by construction; it is never out of date.
    await toasts.expectNeverShown("agent-updating-toast");
  });

  for (const width of [1280, 390]) {
    test(`outbox retries a definite failure with its original identity at width ${width}`, async ({
      page,
      unrelatedRunningScenario,
    }, testInfo) => {
      const { agent, gate } = unrelatedRunningScenario;
      await page.setViewportSize({ width, height: 844 });
      await openAgentRoute(page, { workspaceId: agent.workspaceId, agentId: agent.agentId });
      await expectComposerVisible(page);
      await fillComposerDraft(page, "Retry this original saved message");
      await page.getByRole("button", { name: "Send message", exact: true }).click();
      const first = await gate.waitForRequest();
      gate.reject({ outcome: "not_submitted" });
      const failure = page.getByText("Not delivered. Retry this saved message.", { exact: true });
      await expect(failure).toBeVisible();
      if (width === 390) {
        const retry = page.getByRole("button", { name: "Retry delivery", exact: true });
        await expect
          .poll(async () => {
            const description = await failure.boundingBox();
            const action = await retry.boundingBox();
            return Boolean(description && action && action.y >= description.y + description.height);
          })
          .toBe(true);
      }
      await page.screenshot({ path: testInfo.outputPath(`outbox-failed-${width}.png`) });
      await page.getByRole("button", { name: "Retry delivery", exact: true }).click();
      const second = await gate.waitForRequest(2);
      expect(first.messageId).toBeTruthy();
      expect(second.messageId).toBe(first.messageId);
      gate.accept(1);
      await expect(page.getByRole("button", { name: "Retry delivery", exact: true })).toHaveCount(
        0,
      );
      await expect(
        page.getByTestId("user-message").filter({ hasText: "Retry this original saved message" }),
      ).toHaveCount(1);
      await page.screenshot({ path: testInfo.outputPath(`outbox-retry-${width}.png`) });
    });
  }
  test("outbox checks uncertain delivery without submitting another prompt", async ({
    page,
    unrelatedRunningScenario,
  }) => {
    const { gate } = unrelatedRunningScenario;
    await fillComposerDraft(page, "Check this uncertain delivery");
    await page.getByRole("button", { name: "Send message", exact: true }).click();
    await gate.waitForRequest();
    gate.reject({ outcome: "unknown" });
    await expect(
      page.getByText("Delivery is unconfirmed. Check status before taking another action.", {
        exact: true,
      }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Check delivery status", exact: true }).click();
    await expect(
      page.getByRole("button", { name: "Check delivery status", exact: true }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Find message", exact: true }).click();
    await expect(page.getByTestId("user-message-highlight")).toContainText(
      "Check this uncertain delivery",
    );
    await expect(
      page.getByText("Delivery is unconfirmed. Check status before taking another action.", {
        exact: true,
      }),
    ).toBeVisible();
    expect(gate.requestCount()).toBe(1);
    await expect(page.getByRole("button", { name: "Retry delivery", exact: true })).toHaveCount(0);
  });

  test("retains a rejected submission before its error and accepts its retry", async ({
    page,
    rejectionScenario,
  }, testInfo) => {
    const prompt = "Restore this rejected submission.";
    await submitMessageThatWillBeRejected(page, prompt);
    await expectRejectedSubmissionRestored(page, { prompt, ...rejectionScenario });
    await expectRejectedPromptBeforeError(page, prompt, rejectionScenario.errorMessage);
    await page.screenshot({ path: testInfo.outputPath("message-delivery-before-jump.png") });
    await page.getByRole("button", { name: "Find message", exact: true }).click();
    const highlighted = page.getByTestId("user-message-highlight");
    await expect(highlighted).toHaveCount(1);
    await expect(highlighted).toContainText(prompt);
    await expect(highlighted).toBeInViewport();
    await expect(
      page.getByRole("alert").filter({ hasText: rejectionScenario.errorMessage }),
    ).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("message-delivery-recovery.png") });
    await retryRestoredSubmission(page, prompt);
    await expect(highlighted).toHaveCount(0);
  });
  test("Find message reports a hidden target instead of claiming a successful reveal", async ({
    page,
    rejectionScenario,
  }) => {
    const prompt = "This failed message is hidden by a plugin.";
    await withDirectoryPlugin({
      pluginId: "hide-submitted-message",
      source: `export default function contribute(client) {
        client.addTimelineTransformer({ id: "hide", query: { itemType: "user_message" }, transform: () => ({ items: [] }) });
        return () => {};
      }`,
      run: async () => {
        await approveClientPluginsInUi(page, ["hide-submitted-message"]);
        await submitMessageThatWillBeRejected(page, prompt);
        await expectRejectedSubmissionRestored(page, { prompt, ...rejectionScenario });
        await expect(page.getByTestId("user-message").filter({ hasText: prompt })).toHaveCount(0);
        await page.getByRole("button", { name: "Find message", exact: true }).click();
        await expect(
          page.getByRole("alert").filter({ hasText: "Delivery is still unconfirmed" }),
        ).toBeVisible();
        await expect(page.getByTestId("user-message-highlight")).toHaveCount(0);
        await expectComposerText(page, prompt);
      },
    });
  });

  test("finds a cached failed message offline without losing the draft", async ({
    page,
    rejectionScenario,
  }) => {
    const prompt = "Keep this failed draft while locating it offline.";
    await submitMessageThatWillBeRejected(page, prompt);
    await expectRejectedSubmissionRestored(page, { prompt, ...rejectionScenario });
    await page.evaluate(() => window.dispatchEvent(new Event("offline")));
    await page.getByRole("button", { name: "Find message", exact: true }).click();
    await expect(page.getByTestId("user-message-highlight")).toContainText(prompt);
    await expectComposerText(page, prompt);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
  });

  test("keeps a failed message location after a later queued send succeeds", async ({
    page,
    rejectionScenario,
  }) => {
    const failedPrompt = "Locate this earlier rejected message.";
    const queuedPrompt = "This later queued message succeeds.";
    await submitMessageThatWillBeRejected(page, failedPrompt);
    await expectRejectedSubmissionRestored(page, { prompt: failedPrompt, ...rejectionScenario });
    await rejectionScenario.agent.client.sendAgentMessage(
      rejectionScenario.agent.agentId,
      "Keep an unrelated turn active.",
    );
    await expect(
      page.getByTestId("user-message").filter({ hasText: "Keep an unrelated turn active." }),
    ).toBeVisible();
    await queueMessage(page, queuedPrompt);
    await page.getByRole("button", { name: "Send queued message now" }).click();
    await expect(
      page.getByTestId("user-message").filter({ hasText: queuedPrompt }),
    ).toHaveAttribute("aria-busy", "false");
    await expect(
      page.getByRole("alert").filter({ hasText: rejectionScenario.errorMessage }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Find message", exact: true }).click();
    const highlighted = page.getByTestId("user-message-highlight");
    await expect(highlighted).toHaveCount(1);
    await expect(highlighted).toContainText(failedPrompt);
    await expect(highlighted).not.toContainText(queuedPrompt);
  });

  test("keeps a follow-up draft after the earlier send is rejected", async ({ page }, testInfo) => {
    const gate = await gateNextAgentMessage(page);
    const agent = await seedMockAgentWorkspace({
      repoPrefix: `pending-rejection-${testInfo.workerIndex}-`,
      title: "Pending rejection",
      model: "ten-second-stream",
      featureValues: { mockPromptRejections: 1 },
    });
    try {
      await openAgentRoute(page, { workspaceId: agent.workspaceId, agentId: agent.agentId });
      await expectAgentIdle(page);
      await submitMessage(page, "Send this first.");
      await gate.waitForRequest();
      await fillComposerDraft(page, "Keep this follow-up.");
      gate.accept();
      await expect(
        page.getByRole("alert").filter({ hasText: "Requested mock prompt rejection" }),
      ).toBeVisible();
      await expectComposerText(page, "Keep this follow-up.");
    } finally {
      await agent.cleanup();
    }
  });

  test("restores an ambiguous Steer failure without retrying or interrupting", async ({
    page,
  }, testInfo) => {
    test.setTimeout(120_000);
    const gate = await installDaemonWebSocketGate(page);
    const prompt = "Restore this ambiguous Steer submission.";
    const agent = await startRunningMockAgent(page, {
      prefix: `steer-ambiguous-${testInfo.workerIndex}-`,
      model: "one-minute-stream",
      prompt: "Keep this turn active while a Steer request fails.",
      featureValues: { mockSteerAmbiguousFailures: 1 },
    });
    try {
      await configureSteerInSettings(page);
      await page.goBack();
      await expectComposerVisible(page);
      await expectAgentReadyToInterrupt(page);
      const sendsBefore = gate.getClientRequestCount("send_agent_message_request");
      const cancelsBefore = gate.getClientRequestCount("cancel_agent_request");

      await submitMessageThatWillBeRejected(page, prompt);
      await expectRejectedSubmissionRestored(page, {
        prompt,
        errorMessage: "Requested mock steer transport failure",
        preservesActiveTurn: true,
      });
      await expect(page.getByTestId("user-message").filter({ hasText: prompt })).toHaveCount(0);

      expect(gate.getClientRequestCount("send_agent_message_request")).toBe(sendsBefore + 1);
      expect(gate.getClientRequestCount("cancel_agent_request")).toBe(cancelsBefore);
      expect(gate.getClientRequests("send_agent_message_request").at(-1)).toMatchObject({
        text: prompt,
        activeTurnBehavior: "steer",
      });
    } finally {
      gate.restore();
      await agent.cleanup();
    }
  });

  test("starts a new visual turn on an optimistic Steer prompt while keeping the runtime turn active", async ({
    page,
  }, testInfo) => {
    test.setTimeout(120_000);
    const gate = await installDaemonWebSocketGate(page);
    const agent = await startRunningMockAgent(page, {
      prefix: `steer-optimistic-${testInfo.workerIndex}-`,
      model: "one-minute-stream",
      prompt: "Keep this turn active while the user steers it.",
    });
    try {
      await configureSteerInSettings(page);
      await page.goBack();
      await expectComposerVisible(page);
      await expectAgentReadyToInterrupt(page);
      gate.holdNextServerMessage("send_agent_message_response");
      await submitMessage(page, "hello");
      await gate.waitForHeldServerMessage("send_agent_message_response");
      await expect(page.getByText("hello", { exact: true })).toHaveCount(1);
      await expect(page.getByText(/^Worked for/)).toHaveCount(1);
      await expectAgentReadyToInterrupt(page);
      gate.releaseHeldServerMessage("send_agent_message_response");
      await expect(page.getByText("hello", { exact: true })).toHaveCount(1);
      await expect(page.getByText(/^Worked for/)).toHaveCount(1);
    } finally {
      gate.restore();
      await agent.cleanup();
    }
  });

  test("sends interrupt behavior on the wire when the user opts out of steering", async ({
    page,
  }, testInfo) => {
    test.setTimeout(120_000);
    const gate = await gateNextAgentMessage(page);
    const agent = await startRunningMockAgent(page, {
      prefix: `interrupt-submission-${testInfo.workerIndex}-`,
      model: "one-minute-stream",
      prompt: "Keep this turn active until the user interrupts it.",
    });
    try {
      await configureInterruptInSettings(page);
      await page.goBack();
      await expectComposerVisible(page);
      await expectAgentReadyToInterrupt(page);

      const prompt = "Interrupt the running turn.";
      await fillComposerDraft(page, prompt);
      await expect(
        page.getByRole("button", { name: "Send and interrupt", exact: true }),
      ).toHaveCount(1);
      await composerLocator(page).press("Enter");

      const request = await gate.waitForRequest();
      expect(request.activeTurnBehavior).toBe("interrupt");
      gate.accept();
      await expect(page.getByTestId("user-message").filter({ hasText: prompt })).toHaveCount(1);
    } finally {
      await agent.cleanup();
    }
  });

  test("queues a draft by holding Send while a tap still steers", async ({ page }, testInfo) => {
    test.setTimeout(120_000);
    const gate = await gateNextAgentMessage(page);
    const agent = await startRunningMockAgent(page, {
      prefix: `hold-send-queue-${testInfo.workerIndex}-`,
      model: "one-minute-stream",
      prompt: "Keep this turn active while the user holds Send.",
    });
    try {
      await expectComposerVisible(page);
      await expectAgentReadyToInterrupt(page);

      const queuedPrompt = "Queue this follow-up by holding Send.";
      await test.step("holding Send queues the draft", async () => {
        await fillComposerDraft(page, queuedPrompt);
        await holdSendButton(page, "Send and steer");
        expect((await gate.waitForRequest()).activeTurnBehavior).toBe("queue");
        gate.accept();
        await expectQueuedMessageButton(page);
        await expectComposerText(page, "");
        await expectAgentReadyToInterrupt(page);
        await expect(
          page.getByTestId("user-message").filter({ hasText: queuedPrompt }),
        ).toHaveCount(0);
      });

      await test.step("tapping Send still steers without sweeping the queued row", async () => {
        const steeredPrompt = "Steer this turn with a tap.";
        await fillComposerDraft(page, steeredPrompt);
        await page.getByRole("button", { name: "Send and steer", exact: true }).click();

        const request = await gate.waitForRequest(2);
        expect(request.text).toBe(steeredPrompt);
        expect(request.activeTurnBehavior).toBe("steer");
        gate.accept(1);
        const steeredMessage = page.getByTestId("user-message").filter({ hasText: steeredPrompt });
        await expect(steeredMessage).toHaveCount(1);
        await expect(steeredMessage).toHaveAttribute("aria-busy", "false");
        await expect(page.getByRole("button", { name: "Send queued message now" })).toHaveCount(1);
        await expect(
          page.getByTestId("user-message").filter({ hasText: queuedPrompt }),
        ).toHaveCount(0);
      });
    } finally {
      await agent.cleanup();
    }
  });

  test("replays Claude-shaped steering inside one active turn", async ({ page }, testInfo) => {
    test.setTimeout(120_000);
    await replaySteeredSleepTurnInBrowser(page, testInfo, "claude");
  });

  test("replays Codex-shaped steering inside one active turn", async ({ page }, testInfo) => {
    test.setTimeout(120_000);
    await replaySteeredSleepTurnInBrowser(page, testInfo, "codex");
  });

  test("restores the draft when queueing loses the connection", async ({ page }, testInfo) => {
    test.setTimeout(120_000);
    const gate = await gateNextAgentMessage(page);
    const agent = await startRunningMockAgent(page, {
      prefix: `queue-connection-lost-${testInfo.workerIndex}-`,
      model: "one-minute-stream",
      prompt: "Keep the agent running while a message queues.",
    });
    const prompt = "Keep this draft if queueing fails.";
    try {
      await fillComposerDraft(page, prompt);
      await sendDraftToQueue(page);
      await gate.waitForRequest();
      await gate.disconnect();
      await expectFailedSubmissionRestored(page, prompt);
    } finally {
      await agent.cleanup();
    }
  });

  test("does not accept a failed submission from an unrelated running turn", async ({
    page,
    unrelatedRunningScenario,
  }) => {
    const prompt = "Restore this unsent prompt.";
    await submitMessageThatWillBeRejected(page, prompt);
    await unrelatedRunningScenario.gate.waitForRequest();
    await unrelatedRunningScenario.agent.client.sendAgentMessage(
      unrelatedRunningScenario.agent.agentId,
      "Start an unrelated turn.",
    );
    await expect(
      page.getByTestId("user-message").filter({ hasText: "Start an unrelated turn." }),
    ).toBeVisible();
    await unrelatedRunningScenario.gate.disconnect();
    await expectFailedSubmissionRestored(page, prompt);
    const viewMessage = page.getByRole("button", { name: "Find message", exact: true });
    await viewMessage.click();
    await expect(page.getByTestId("view-submitted-message-error")).toHaveText(
      "Could not refresh the conversation. Delivery is still unconfirmed. Reconnect and try finding the message again.",
    );
    await expect(page.getByTestId("user-message-highlight")).toHaveCount(0);
    await expect(viewMessage).toBeEnabled();
  });

  test("keeps a submitted prompt before its response when canonical history arrives", async ({
    page,
  }, testInfo) => {
    test.setTimeout(90_000);
    await expectInterruptedTurnOrderAfterReconnect(page, testInfo);
  });

  test("keeps a streaming hidden submission before its output after workspace eviction", async ({
    page,
  }, testInfo) => {
    test.setTimeout(240_000);
    await expectHiddenStreamingSubmissionOrderAfterWorkspaceEviction(page, testInfo);
  });

  test("clears an attachment-only submission when canonical history arrives after a missed running transition", async ({
    page,
  }, testInfo) => {
    test.setTimeout(90_000);
    await expectCompletedSubmissionClearsAfterMissedRunningTransition(page, testInfo);
  });

  test("clears a provider acknowledgement that arrives before RPC acceptance", async ({
    page,
  }, testInfo) => {
    test.setTimeout(90_000);
    await expectProviderAcknowledgementBeforeRpcAcceptanceSettlesSubmission(page, testInfo);
  });

  test("keeps an old-daemon replacement answer after its interrupted prompt", async ({
    page,
  }, testInfo) => {
    test.setTimeout(90_000);
    await expectLegacyAssistantStartsAfterInterruptedPrompt(page, testInfo);
  });

  test("preserves newer live output when a stale canonical page arrives", async ({
    page,
  }, testInfo) => {
    test.setTimeout(90_000);
    await expectStaleCanonicalPagePreservesNewerLiveOutput(page, testInfo);
  });

  test("uses canonical order when another client turn overtakes a held submission", async ({
    page,
  }, testInfo) => {
    await expectCanonicalOrderWinsAcrossOverlappingClients(page, testInfo);
  });

  test("keeps a daemon-handled submitted row after authoritative reload", async ({
    page,
  }, testInfo) => {
    await expectDaemonHandledSubmissionSurvivesReload(page, testInfo);
  });

  test("uses untracked optimistic rows for an old host", async ({ page }, testInfo) => {
    await expectOldHostSubmissionBehavior(page, testInfo);
  });
});

test.describe("compact message recovery", () => {
  test.use({ viewport: { width: 390, height: 844 } });
  test("compact Find message reveals the failed prompt and retains the draft", async ({
    page,
    rejectionScenario,
  }) => {
    const prompt = "Recover this prompt in the compact layout.";
    await attachImageFromMenu(page, IMAGE);
    await expectAttachmentPill(page, "composer-image-attachment-pill");
    await fillComposerDraft(page, prompt);
    // Compact editors use Enter for a newline; send through the visible control.
    await page.getByRole("button", { name: "Send message", exact: true }).click();
    await expectRejectedSubmissionRestored(page, { prompt, ...rejectionScenario });
    await page.getByRole("button", { name: "Find message", exact: true }).click();
    await expect(page.getByTestId("user-message-highlight")).toContainText(prompt);
    await expect(page.getByTestId("user-message-highlight")).toBeInViewport();
    await expectComposerText(page, prompt);
  });
});
