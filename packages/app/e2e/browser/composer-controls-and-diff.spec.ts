import type { Locator } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test, type Page } from "../support/fixtures";
import { expectNearBottom } from "../support/helpers/agent-bottom-anchor";
import { gateNextAgentMessage } from "../support/helpers/agent-message-gate";
import { expectAgentIdle } from "../support/helpers/agent-stream";
import {
  appendSettledTimelineTurns,
  createSettledMockAgent,
} from "../support/helpers/assistant-images";
import {
  attachComposerTestImage,
  attachFileFromMenu,
  cancelAgent,
  composerLocator,
  configureComposerQueueSend,
  expectAttachmentPill,
  expectComposerText,
  expectComposerVisible,
  expectWorkspaceHeaderVisible,
  fillComposerDraft,
  sendDraftToQueue,
  submitMessageWithButton,
} from "../support/helpers/composer";
import {
  cancelQueuedMessage,
  editQueuedMessage,
  expectComposerOnScreen,
  expectDeliveredImage,
  expectDeliveredOnce,
  openSecondClient,
  queueMessage,
  queuePausedNotice,
  queueThroughHost,
  queuedRow,
  queuedRows,
  reopenAgent,
  scrollQueueFrom,
  seedAgentWithOpenTurn,
  sendQueuedMessageNow,
} from "../support/helpers/composer-queue";
import {
  installDaemonWebSocketGate,
  type DaemonWebSocketGate,
} from "../support/helpers/daemon-websocket-gate";
import { clickNewChat, gotoWorkspace } from "../support/helpers/launcher";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { seedWorkspace } from "../support/helpers/seed-client";
import { approveClientPluginsInUi } from "../support/helpers/plugin-execution-approval";
import { withInstalledDirectoryPlugins } from "../support/helpers/plugin-fixture";
import { swipeTouchHorizontal } from "../support/helpers/settings";
import { waitForSettledPosition } from "../support/helpers/sheet-layout";
import { seedSubagent } from "../support/helpers/subagents";
import {
  dragTabIntoExplorer,
  ensureExplorerSidebar,
  openFilesPanel,
  scrollDiffToEnd,
} from "../support/helpers/workspace-tabs";

const VOICE_MODE = "Enable Voice mode";
const SEND = "Send message";
const SHORTCUT_MOD = process.platform === "darwin" ? "Meta" : "Control";
const APP_SETTINGS_KEY = "@paseo:app-settings";
const isAgentRunning = (snapshot: { status: string }) => snapshot.status === "running";

type SeededWorkspace = Awaited<ReturnType<typeof seedWorkspace>>;
type Pane = "main" | "dock";

const PANE_TEST_IDS: Record<Pane, string> = {
  main: "workspace-pane-main",
  dock: "workspace-explorer-sidebar",
};

function modelControl(page: Page) {
  return page.getByRole("button", { name: "Select model (Ten second stream)", exact: true });
}

function thinkingControl(page: Page, effort: string) {
  return page.getByRole("button", { name: `Select thinking option (${effort})`, exact: true });
}

async function toggleModelPickerFromComposer(page: Page) {
  await composerLocator(page).focus();
  await page.keyboard.press(`${SHORTCUT_MOD}+Slash`);
}

async function expectModelPickerClosesFromSearch(page: Page) {
  const search = page.getByPlaceholder(/Search (all )?models/);
  await expect(search).toBeVisible();
  await search.focus();
  await page.keyboard.press(`${SHORTCUT_MOD}+Slash`);
  await expect(search).toBeHidden();
}

async function cycleComposerEffort(page: Page) {
  await composerLocator(page).focus();
  await page.keyboard.press(`${SHORTCUT_MOD}+Shift+Slash`);
}

async function expectShortcutHint(
  page: Page,
  control: ReturnType<typeof modelControl>,
  label: string,
) {
  await control.hover();
  const tooltip = page.getByRole("tooltip").filter({ hasText: label });
  await expect(tooltip).toContainText("/");
}

function pane(page: Page, which: Pane) {
  return page.getByTestId(PANE_TEST_IDS[which]).filter({ visible: true });
}

function paneComposerInput(page: Page, which: Pane) {
  return pane(page, which).getByRole("textbox", { name: "Message agent..." });
}

function paneAgentTab(page: Page, which: Pane, agentId: string) {
  return pane(page, which).getByTestId(`workspace-tab-agent_${agentId}`);
}

async function startRunningWorkspaceAgent(
  page: Page,
  workspace: SeededWorkspace,
  title: string,
): Promise<string> {
  const agent = await workspace.client.createAgent({
    provider: "mock",
    cwd: workspace.repoPath,
    workspaceId: workspace.workspaceId,
    title,
    modeId: "load-test",
    model: "five-minute-stream",
    initialPrompt: `Keep running ${title}.`,
  });
  await workspace.client.waitForAgentUpsert(
    agent.id,
    (snapshot) => snapshot.status === "running",
    15_000,
  );
  await expect(paneAgentTab(page, "main", agent.id)).toBeVisible();
  return agent.id;
}

async function dockAgentBesideMain(page: Page, dockAgentId: string, mainAgentId: string) {
  await ensureExplorerSidebar(page);
  await dragTabIntoExplorer(page, `agent_${dockAgentId}`);
  await expect(paneAgentTab(page, "dock", dockAgentId)).toBeVisible();
  // Click the tab's leading edge; its close button overlays the trailing edge on hover.
  await paneAgentTab(page, "main", mainAgentId).click({ position: { x: 12, y: 13 } });
  await expect(paneComposerInput(page, "dock")).toBeVisible();
}

async function agentStatus(workspace: SeededWorkspace, agentId: string): Promise<string | null> {
  const fetched = await workspace.client.fetchAgent({ agentId });
  return fetched?.agent.status ?? null;
}

async function expectAgentInterrupted(
  workspace: SeededWorkspace,
  agentId: string,
  gate: DaemonWebSocketGate,
) {
  await expect
    .poll(() =>
      gate.getClientRequests("cancel_agent_request").some((request) => request.agentId === agentId),
    )
    .toBe(true);
  await expect.poll(() => agentStatus(workspace, agentId), { timeout: 15_000 }).toBe("idle");
}

async function expectAgentRunning(workspace: SeededWorkspace, agentId: string) {
  expect(await agentStatus(workspace, agentId)).toBe("running");
}

function visibleMainPane(page: Page) {
  return page.getByTestId("workspace-pane-main").filter({ visible: true });
}

function composerChangesPill(page: Page) {
  return page.getByRole("button", { name: "Open Changes tab", exact: true });
}

async function revealComposerChangesInExplorer(page: Page) {
  await composerChangesPill(page).click();
  const explorer = await ensureExplorerSidebar(page);
  await expect(explorer.getByTestId("changes-tree-panel")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("workspace-tab-working_diff")).toHaveCount(0);
}

async function openComposerDiff(page: Page) {
  await composerChangesPill(page).click();
}

async function seedChangedAgent(
  repoPrefix: string,
  featureValues?: Record<string, unknown>,
  files: Array<{ path: string; content: string }> = [],
) {
  const workspace = await seedMockAgentWorkspace({
    repoPrefix,
    featureValues,
    title: "Composer diff stat",
    repo: {
      withRemote: true,
      files: [{ path: ".gitignore", content: "/remote.git/\n" }, ...files],
    },
  });
  try {
    await writeFile(
      path.join(workspace.cwd, "README.md"),
      "# Temp Repo\nexport const one = 1;\nexport const two = 2;\n",
    );
    await workspace.client.checkoutRefresh(workspace.cwd);
    await expect
      .poll(async () => {
        const workspaces = await workspace.client.fetchWorkspaces();
        return (
          workspaces.entries.find((entry) => entry.id === workspace.workspaceId)?.diffStat ?? null
        );
      })
      .toEqual({ additions: 2, deletions: 0 });
    return workspace;
  } catch (error) {
    await workspace.cleanup();
    throw error;
  }
}

async function tapFirstAddedDiffLine(
  page: Page,
  surface: Locator = page.getByTestId("working-diff-panel"),
) {
  const body = surface.getByTestId("diff-file-0-body");
  await expect(body).toBeVisible({ timeout: 30_000 });
  const bounds = await body.boundingBox();
  if (!bounds) throw new Error("Expanded diff body has no bounds");
  const fontSize = await surface
    .getByTestId("git-diff-canvas")
    .evaluate((element) => Number.parseFloat(getComputedStyle(element).fontSize));
  await page.touchscreen.tap(bounds.x + 120, bounds.y + Math.round(fontSize * 1.5) * 2.5);
}

async function openWideAgentWorkspace(
  page: Page,
  workspace: Awaited<ReturnType<typeof seedChangedAgent>>,
) {
  await page.setViewportSize({ width: 1400, height: 900 });
  await openAgentRoute(page, { workspaceId: workspace.workspaceId, agentId: workspace.agentId });
  await expect(page.getByTestId("wide-shell")).toBeVisible();
}

async function openReviewDiff(page: Page, workspace: Awaited<ReturnType<typeof seedChangedAgent>>) {
  await openWideAgentWorkspace(page, workspace);
  await expect(composerChangesPill(page)).toBeVisible({ timeout: 30_000 });
  await revealComposerChangesInExplorer(page);
  await openComposerDiff(page);
  await expect(page.getByTestId("diff-file-0-body")).toBeVisible();
}

async function returnToReviewDiff(
  page: Page,
  workspace: Awaited<ReturnType<typeof seedChangedAgent>>,
) {
  await openWideAgentWorkspace(page, workspace);
  await expect(page.getByTestId("workspace-tab-working_diff")).toBeVisible({ timeout: 30_000 });
  await selectDiffTab(page);
  await expect(page.getByTestId("diff-file-0-body")).toBeVisible();
}

async function saveReviewComment(page: Page, body: string) {
  await page.getByRole("textbox", { name: "Review comment" }).fill(body);
  await page.getByRole("button", { name: "Save review comment", exact: true }).click();
  await expect(page.getByRole("button", { name: "Bottom sheet backdrop" })).toHaveCount(0);
}

async function cancelReviewComment(page: Page) {
  await page.getByRole("button", { name: "Cancel review comment", exact: true }).click();
  await expect(page.getByRole("button", { name: "Bottom sheet backdrop" })).toHaveCount(0);
}

async function sendReviewThroughComposer(page: Page, agentId: string) {
  await page.getByTestId(`workspace-tab-agent_${agentId}`).click();
  await expect(page.getByTestId("composer-review-attachment-pill")).toBeVisible();
  await page.getByRole("textbox", { name: "Message agent..." }).fill("Address this review");
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await expect(page.getByText("Address this review", { exact: true }).first()).toBeVisible();
  await expect(page.getByTestId("composer-review-attachment-pill")).toHaveCount(0);
}

async function addSavedReview(
  page: Page,
  body: string,
  surface: Locator = page.getByTestId("working-diff-panel"),
) {
  await tapFirstAddedDiffLine(page, surface);
  await saveReviewComment(page, body);
  await expectSavedReview(page, body, surface);
}

async function expectSavedReview(
  page: Page,
  body: string,
  surface: Locator = page.getByTestId("working-diff-panel"),
) {
  await expect(surface.getByText(body, { exact: true })).toBeVisible();
}

async function editSavedReview(page: Page, expectedBody: string) {
  await page
    .getByTestId("working-diff-panel")
    .getByRole("button", { name: "Edit review comment", exact: true })
    .click();
  await expect(page.getByRole("textbox", { name: "Review comment" })).toHaveValue(expectedBody);
}

async function sendFeedback(page: Page, count: number) {
  await page.getByRole("button", { name: `Send feedback (${count})`, exact: true }).click();
}

async function expectFeedbackSent(page: Page, recipient: string) {
  await expect(page.getByTestId("app-toast")).toHaveText(`Feedback sent to ${recipient}`);
  await expect(page.getByTestId("working-diff-panel")).toBeVisible();
}

async function showCompactLayout(page: Page) {
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByTestId("compact-shell")).toBeVisible();
}

async function showWideLayout(page: Page) {
  await page.setViewportSize({ width: 1400, height: 900 });
  await expect(page.getByTestId("wide-shell")).toBeVisible();
}

async function selectAgentTab(page: Page, agentId: string) {
  await page.getByTestId(`workspace-tab-agent_${agentId}`).click({ position: { x: 12, y: 13 } });
}

async function selectDiffTab(page: Page) {
  await page.getByTestId("workspace-tab-working_diff").click({ position: { x: 12, y: 13 } });
}

async function fillReviewComment(page: Page, body: string) {
  await page.getByRole("textbox", { name: "Review comment" }).fill(body);
}

async function expectReviewAbsent(page: Page, body: string) {
  await expect(page.getByTestId("working-diff-panel").getByText(body, { exact: true })).toHaveCount(
    0,
  );
}

async function reloadReview(page: Page) {
  await page.reload();
  await expect(page.getByTestId("working-diff-panel")).toBeVisible({ timeout: 30_000 });
}

async function expectInlineCommentEditor(page: Page) {
  await expect(page.getByTestId("inline-review-editor")).toBeVisible();
  await expect(page.getByTestId("review-comment-sheet")).toHaveCount(0);
}

async function expectCompactCommentSheet(page: Page) {
  await expect(page.getByTestId("review-comment-sheet")).toBeVisible();
  await expect(page.getByText("README.md · +2", { exact: true })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Review comment" })).toBeInViewport({ ratio: 1 });
  for (const action of ["Save", "Cancel"]) {
    await expect(
      page.getByRole("button", { name: `${action} review comment`, exact: true }),
    ).toBeInViewport({ ratio: 1 });
  }
  await expect(page.getByTestId("inline-review-editor")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Save review comment", exact: true }),
  ).toBeDisabled();
}

function feedbackButton(page: Page) {
  return page.getByRole("button", { name: "Send feedback (1)", exact: true });
}

async function openFeedbackWithKeyboard(page: Page) {
  await feedbackButton(page).focus();
  await expectFeedbackFocused(page);
  await reopenFeedbackWithKeyboard(page);
}

async function reopenFeedbackWithKeyboard(page: Page) {
  await page.keyboard.press("Enter");
  await expectRecipientMenu(page);
  const recipient = page.getByRole("menuitem", { name: "Composer diff stat", exact: true });
  await recipient.focus();
  await expect(recipient).toBeFocused();
}

async function expectFeedbackFocused(page: Page) {
  await expect(feedbackButton(page)).toBeFocused();
}

async function closeAgentTab(page: Page, agentId: string) {
  await page.getByTestId(`workspace-tab-agent_${agentId}`).click({ button: "right" });
  await page.getByTestId(`workspace-tab-context-agent_${agentId}-close`).click();
  await expect(page.getByTestId(`workspace-tab-agent_${agentId}`)).toHaveCount(0);
}

async function expectFeedbackUnavailable(page: Page) {
  await expect(page.getByRole("button", { name: "Send feedback (1)", exact: true })).toBeDisabled();
  await expect(
    page.getByText("Open an agent tab in this workspace to send feedback.", { exact: true }),
  ).toBeVisible();
}

async function createReviewRecipient(
  workspace: Awaited<ReturnType<typeof seedChangedAgent>>,
  title: string,
) {
  return workspace.client.createAgent({
    provider: "mock",
    cwd: workspace.cwd,
    workspaceId: workspace.workspaceId,
    title,
    modeId: "load-test",
    model: "e2e-fast-stream",
  });
}

async function expectRecipientMenu(page: Page) {
  for (const name of ["Composer diff stat", "Second reviewer"]) {
    await expect(page.getByRole("menuitem", { name, exact: true })).toBeInViewport({ ratio: 1 });
  }
  await expect(page.getByRole("menuitem")).toHaveCount(2);
}

async function dismissRecipientMenu(page: Page) {
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menuitem")).toHaveCount(0);
}

async function chooseFeedbackRecipient(page: Page, name: string) {
  await page.getByRole("menuitem", { name, exact: true }).click();
}

async function expectFeedbackFailure(page: Page) {
  await expect(
    page.getByText("Requested mock prompt rejection", { exact: true }).first(),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Send feedback (1)", exact: true })).toBeEnabled();
}

async function expectFeedbackPending(page: Page, count = 1) {
  await expect(
    page.getByRole("button", { name: `Sending feedback (${count})`, exact: true }),
  ).toBeDisabled();
}

async function seedMultiFileReview() {
  const workspace = await seedChangedAgent("review-feedback-navigation-", undefined, [
    { path: "z-last.ts", content: "export const final = 0;\n" },
  ]);
  await writeFile(
    path.join(workspace.cwd, "z-last.ts"),
    Array.from({ length: 120 }, (_, index) => `export const value${index} = ${index};`).join("\n") +
      "\n",
  );
  await workspace.client.checkoutRefresh(workspace.cwd);
  return workspace;
}

async function expectFeedbackReachable(page: Page) {
  const sendFeedbackButton = page.getByRole("button", { name: "Send feedback (1)", exact: true });
  await expect(sendFeedbackButton).toBeInViewport({ ratio: 1 });
  await sendFeedbackButton.click({ trial: true });
}

async function expectReviewNavigationReachable(page: Page) {
  await expectFeedbackReachable(page);
  const jump = page.getByRole("button", { name: "Jump to file", exact: true });
  await expect(jump).toBeInViewport({ ratio: 1 });
  await jump.click({ trial: true });
}

async function jumpToReviewFile(page: Page, name: string) {
  await page.getByRole("button", { name: "Jump to file", exact: true }).click();
  const sheet = page.getByTestId("changes-jump-to-file-sheet");
  await page
    .getByTestId("changes-file-tree")
    .filter({ visible: true })
    .getByText(name, { exact: true })
    .click();
  await expect(sheet).toHaveCount(0);
  await expect(reviewFileHeader(compactReviewSurface(page), name)).toBeInViewport();
}

async function navigateWideReviewFile(page: Page, name: string) {
  const explorer = await ensureExplorerSidebar(page);
  await explorer.getByTestId("changes-tree-panel").getByText(name, { exact: true }).click();
  await expect(reviewFileHeader(page.getByTestId("working-diff-panel"), name)).toBeInViewport();
}

async function setReadmeDiff(
  workspace: Awaited<ReturnType<typeof seedChangedAgent>>,
  changed: boolean,
) {
  await writeFile(
    path.join(workspace.cwd, "README.md"),
    changed ? "# Temp Repo\nexport const one = 1;\nexport const two = 2;\n" : "# Temp Repo\n",
  );
  await workspace.client.checkoutRefresh(workspace.cwd);
}

async function expectUnmatchedFeedback(page: Page) {
  await expect(page.getByRole("button", { name: "Send feedback (0)", exact: true })).toBeDisabled();
  await expect(
    page.getByText("Saved comments no longer match this diff.", { exact: true }),
  ).toBeVisible();
}

function compactReviewSurface(page: Page) {
  return page.getByTestId("workspace-explorer-sidebar").filter({ visible: true });
}

async function openCompactReviewExplorer(
  page: Page,
  workspace: Awaited<ReturnType<typeof seedChangedAgent>>,
) {
  await openWideAgentWorkspace(page, workspace);
  await selectAgentTab(page, workspace.agentId);
  await showCompactLayout(page);
  await composerChangesPill(page).click();
  await expect(compactReviewSurface(page).getByTestId("diff-file-0-body")).toBeVisible();
}

function reviewFileHeader(surface: Locator, name: string) {
  return surface.locator(`[data-diff-header-path="${name}"]`).getByTestId(/^diff-file-\d+$/);
}

async function scrollReviewToLastLine(page: Page) {
  const surface = compactReviewSurface(page);
  await scrollDiffToEnd(surface.getByTestId("git-diff-scroll"));
  await expect(surface.getByTestId("diff-file-1-body")).toBeInViewport();
}

async function revealCompactChanges(page: Page) {
  await page.getByTestId("workspace-explorer-toggle").first().click();
  await page
    .getByTestId("workspace-explorer-sidebar")
    .getByTestId("workspace-tab-changes_tree")
    .click();
  await expect(compactReviewSurface(page).getByTestId("diff-file-0-body")).toBeVisible();
}

async function expectReviewEditorBody(page: Page, body: string) {
  await expect(page.getByRole("textbox", { name: "Review comment", exact: true })).toHaveValue(
    body,
  );
}

async function swipeComposerTracks(page: Page, direction: "left" | "right") {
  const track = page.getByTestId("composer-track-scroll");
  const box = await track.boundingBox();
  if (!box) throw new Error("Composer tracks are not visible");
  const startX = direction === "left" ? box.x + box.width - 5 : box.x + 5;
  const endX = direction === "left" ? box.x + 5 : box.x + box.width - 5;
  await swipeTouchHorizontal(page, { startX, endX, y: box.y + box.height / 2, steps: 8 });
}

async function trackScrollOffset(track: Locator): Promise<number> {
  return track.evaluate((node) => node.scrollLeft);
}

test.describe("Composer controls and shortcuts", () => {
  test.describe.configure({ timeout: 120_000 });

  test("swaps voice mode and Send across widths and cycles model and effort shortcuts", async ({
    page,
  }) => {
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "composer-controls-shortcuts-",
      title: "Composer controls and shortcuts",
      model: "ten-second-stream",
      thinkingOptionId: "high",
    });
    try {
      await page.setViewportSize({ width: 1280, height: 800 });
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);

      for (const viewport of [
        { name: "wide", width: 1280, height: 800 },
        { name: "compact", width: 390, height: 844 },
      ]) {
        await test.step(`swap trailing action at ${viewport.name} width`, async () => {
          await page.setViewportSize({ width: viewport.width, height: viewport.height });
          const voiceButton = page.getByRole("button", { name: VOICE_MODE, exact: true });
          const sendButton = page.getByRole("button", { name: SEND, exact: true });
          await expect(voiceButton).toBeVisible();

          const composer = composerLocator(page);
          await composer.focus();
          await composer.press("x");
          await expectComposerText(page, "x");
          await expect(sendButton).toBeVisible();
          await expect(voiceButton).toHaveCount(0);

          await composer.press("Backspace");
          await expectComposerText(page, "");
          await expect(voiceButton).toBeVisible();
          await expect(sendButton).toHaveCount(0);
        });
      }

      await page.setViewportSize({ width: 1280, height: 800 });
      await expect(thinkingControl(page, "High")).toBeVisible();

      await test.step("focus model search without opening tooltip and close via shortcut", async () => {
        await toggleModelPickerFromComposer(page);
        await expect(page.getByPlaceholder(/Search (all )?models/)).toBeFocused();
        await expect(page.getByRole("tooltip").filter({ hasText: "Change model" })).toBeHidden();
        await expectModelPickerClosesFromSearch(page);
      });

      await test.step("show both shortcuts in the toolbar tooltips", async () => {
        await expectShortcutHint(page, modelControl(page), "Change model");
        await expectShortcutHint(page, thinkingControl(page, "High"), "Thinking mode");
      });

      await test.step("wrap from High to Low and advance to Medium", async () => {
        await cycleComposerEffort(page);
        await expect(thinkingControl(page, "Low")).toBeVisible();
        await cycleComposerEffort(page);
        await expect(thinkingControl(page, "Medium")).toBeVisible();
      });

      await test.step("toggle the folded picker and cycle effort in a compact window", async () => {
        await page.setViewportSize({ width: 480, height: 844 });
        const effortLabel = page.getByTestId("combined-model-selector-thinking-label");
        await expect(effortLabel).toHaveText("Medium");
        await toggleModelPickerFromComposer(page);
        const drawerModelRow = page.getByTestId("agent-controls-model");
        await expect(drawerModelRow).toBeVisible();
        await page.keyboard.press(`${SHORTCUT_MOD}+Slash`);
        await expect(drawerModelRow).toBeHidden();
        await cycleComposerEffort(page);
        await expect(effortLabel).toHaveText("High");
      });
    } finally {
      await agent.cleanup();
    }
  });
});

test.describe("Touch composer control folding and new-chat disc", () => {
  test.use({ viewport: { width: 1194, height: 834 }, isMobile: true, hasTouch: true });
  test.describe.configure({ timeout: 180_000 });

  test("folds controls on narrow tablet width, closes open menus, and opens Agent settings sheet", async ({
    page,
  }) => {
    const session = await seedMockAgentWorkspace({
      repoPrefix: "composer-density-fold-",
      title: "Folding chat",
      model: "ten-second-stream",
      thinkingOptionId: "low",
    });
    try {
      await openAgentRoute(page, session);
      const thinking = page.getByTestId("agent-thinking-selector").filter({ visible: true });
      const thinkingMenu = page.getByTestId("combobox-desktop-container");

      await test.step("an open menu stays closed after the controls fold and unfold", async () => {
        await thinking.click();
        await expect(thinkingMenu).toBeVisible();
        await page.setViewportSize({ width: 640, height: 834 });
        await expect(thinking).toHaveCount(0);
        await page.setViewportSize({ width: 1194, height: 834 });
        await expect(thinking).toBeVisible();
        await expect(thinkingMenu).toHaveCount(0);
      });

      await test.step("tapping folded controls opens Agent settings with Model, Thinking, and Mode", async () => {
        await page.setViewportSize({ width: 640, height: 960 });
        const trigger = page
          .getByTestId("combined-model-selector")
          .filter({ visible: true })
          .first();
        await expect(trigger).toBeVisible({ timeout: 30_000 });
        await trigger.click();

        const sheet = page.getByTestId("agent-controls-model-sheet");
        const dialog = sheet.getByRole("dialog");
        await expect(dialog).toBeVisible();
        await expect(dialog).toContainText("Agent settings");

        const modelRow = dialog.getByTestId("agent-controls-model");
        const thinkingSlider = dialog.getByTestId("agent-controls-thinking");
        const modeCard = dialog.getByTestId("mode-control");
        await expect(modelRow).toBeVisible();
        await expect(thinkingSlider).toBeVisible();
        await expect(modeCard).toBeVisible();

        const highStop = dialog.getByTestId("agent-controls-thinking-high");
        await highStop.click();
        await expect(highStop).toHaveAttribute("aria-selected", "true");

        await modelRow.getByRole("button").click();
        await expect(dialog.getByTestId("mobile-model-page")).toBeVisible();
        await expect(dialog.getByTestId("model-search-all-input")).toBeFocused();

        await page.keyboard.press("Escape");
        await expect(modelRow).toBeVisible();
        await expect(highStop).toHaveAttribute("aria-selected", "true");
        await page.keyboard.press("Escape");
        await expect(sheet).toHaveCount(0);
      });
    } finally {
      await session.cleanup();
    }
  });

  test("an empty draft on a new chat holds a disabled send disc until non-empty", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1024, height: 1366 });
    const workspace = await seedWorkspace({ repoPrefix: "composer-placeholder-send-" });
    try {
      await gotoWorkspace(page, workspace.workspaceId);
      await clickNewChat(page);
      const send = page
        .getByTestId("message-input-root")
        .filter({ visible: true })
        .getByRole("button", { name: "Send message", exact: true });
      await expect(send).toBeDisabled({ timeout: 30_000 });
      await fillComposerDraft(page, "Refactor the composer toolbar");
      await expect(send).toBeEnabled();
    } finally {
      await workspace.cleanup();
    }
  });
});

test.describe("Composer Escape target routing", () => {
  test.use({ viewport: { width: 1600, height: 900 } });

  test("Escape dismisses desktop Settings without interrupting and interrupts the last-focused composer across panes", async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const gate = await installDaemonWebSocketGate(page);
    const workspace = await seedWorkspace({ repoPrefix: "composer-escape-target-" });
    try {
      await gotoWorkspace(page, workspace.workspaceId);
      const mainAgentId = await startRunningWorkspaceAgent(page, workspace, "main agent");

      await test.step("Escape on desktop Settings closes it and leaves the agent running", async () => {
        await paneComposerInput(page, "main").click();
        await page.getByTestId("sidebar-settings").filter({ visible: true }).first().click();
        await expect(page).toHaveURL(/\/settings/);
        await page.keyboard.press("Escape");
        await expect(page).toHaveURL(new RegExp(`/workspace/${workspace.workspaceId}`));
        await expectAgentRunning(workspace, mainAgentId);
        expect(gate.getClientRequests("cancel_agent_request")).toEqual([]);
      });

      const dockAgentId = await startRunningWorkspaceAgent(page, workspace, "dock agent");
      await dockAgentBesideMain(page, dockAgentId, mainAgentId);

      await test.step("Escape after main composer blurs interrupts only the main agent", async () => {
        await expectAgentRunning(workspace, mainAgentId);
        await paneComposerInput(page, "main").click();
        await paneComposerInput(page, "main").blur();
        await page.keyboard.press("Escape");
        await expectAgentInterrupted(workspace, mainAgentId, gate);
        await expectAgentRunning(workspace, dockAgentId);
      });

      await test.step("Escape in the dock composer interrupts the dock agent", async () => {
        await expectAgentRunning(workspace, dockAgentId);
        await paneComposerInput(page, "dock").click();
        await page.keyboard.press("Escape");
        await expectAgentInterrupted(workspace, dockAgentId, gate);
      });
    } finally {
      await workspace.cleanup();
    }
  });
});

test.describe("Composer queue", () => {
  test("a queued image prompt can be edited, survives reload, and delivers once on turn end", async ({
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
        await expectComposerText(page, prompt);
        await expectAttachmentPill(page, "composer-image-attachment-pill");
        await expect(composerLocator(page)).toBeFocused();
      });

      await test.step("queue the revised prompt with the same image and survive reload", async () => {
        await queueMessage(page, revised);
        await expect(queuedRow(page, revised)).toContainText("1 attachment");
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

  test("Send now with queue send behavior steers instead of interrupting", async ({ page }) => {
    const prompt = "Fold this into the running turn.";
    await configureComposerQueueSend(page);
    const agent = await seedAgentWithOpenTurn({ repoPrefix: "queue-steer-", title: "Queue steer" });
    try {
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);
      await queueMessage(page, prompt);

      await sendQueuedMessageNow(page, prompt);
      await expectDeliveredOnce(page, prompt);
      const fetched = await agent.client.fetchAgent({ agentId: agent.agentId });
      expect(fetched?.agent.pendingPermissions).toHaveLength(1);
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

  test("retained tabs catch up, agent-sent rows can be cancelled, and long queues scroll and edit cleanly on compact viewports", async ({
    page,
  }) => {
    const initial = "Initial queued row.";
    const hidden = "Arrived while hidden.";
    const agentMessage = "The release notes are ready for review.";
    const texts = Array.from({ length: 20 }, (_, index) => `Queued update ${index + 1}.`);
    const last = "Queued update 20.";
    const withImage = "Describe this screenshot.";
    const agent = await seedAgentWithOpenTurn({
      repoPrefix: "queue-retained-scroll-",
      title: "Queue first",
    });
    try {
      const senderTitle =
        "Release coordination and changelog verification helper for the mobile team";
      const sender = await agent.client.createAgent({
        provider: "mock",
        cwd: agent.cwd,
        workspaceId: agent.workspaceId,
        title: senderTitle,
        model: "e2e-fast-stream",
      });
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);

      await test.step("a message queued by another agent can be cancelled but not edited", async () => {
        await agent.client.sendAgentMessage(agent.agentId, agentMessage, {
          sourceAgentId: sender.id,
          activeTurnBehavior: "queue",
        });
        const row = queuedRow(page, agentMessage);
        await expect(row).toContainText("Sent by Release coordination");
        await expect(row.getByRole("button", { name: "Send queued message now" })).toBeEnabled();
        await expect(row.getByRole("button", { name: "Cancel queued message" })).toBeEnabled();
        await expect(row.getByRole("button", { name: "Edit queued message" })).toHaveCount(0);

        await page.setViewportSize({ width: 390, height: 844 });
        await expect(row).toBeInViewport();
        await cancelQueuedMessage(page, agentMessage);
        await expect(row).toHaveCount(0);
        await page.setViewportSize({ width: 1280, height: 800 });
      });

      await test.step("switching away from a retained tab and back catches up on host-queued rows", async () => {
        await queueMessage(page, initial);
        await page.getByRole("button", { name: senderTitle, exact: true }).click();
        await queueThroughHost(agent, [hidden]);
        await page.getByRole("button", { name: "Queue first", exact: true }).click();
        await expect(queuedRows(page)).toContainText([initial, hidden]);
      });

      await test.step("a long queue scrolls without pushing the composer off screen", async () => {
        const beforeCount = await queuedRows(page).count();
        await queueThroughHost(agent, texts);
        await expect(queuedRows(page)).toHaveCount(beforeCount + texts.length);

        for (const viewport of [
          { width: 1280, height: 800 },
          { width: 390, height: 844 },
          { width: 390, height: 500 },
        ]) {
          await page.setViewportSize(viewport);
          await expect(queuedRow(page, initial)).toBeVisible();
          await expectComposerOnScreen(page);

          await scrollQueueFrom(page, initial, 5000);
          await expect(queuedRow(page, last)).toBeInViewport({ ratio: 0.99 });
          await expectComposerOnScreen(page);

          await scrollQueueFrom(page, last, -5000);
          await expect(queuedRow(page, initial)).toBeInViewport({ ratio: 1 });
        }
      });

      await test.step("editing a queued image prompt on a short phone viewport keeps remaining rows visible", async () => {
        await attachComposerTestImage(page);
        await expectAttachmentPill(page, "composer-image-attachment-pill");
        await queueMessage(page, withImage);

        await page.setViewportSize({ width: 390, height: 500 });
        await editQueuedMessage(page, withImage);
        await expectComposerText(page, withImage);
        await expectAttachmentPill(page, "composer-image-attachment-pill");
        await expect(composerLocator(page)).toBeInViewport({ ratio: 1 });
        await expect(
          page.getByRole("button", { name: "Send and steer", exact: true }),
        ).toBeInViewport({ ratio: 1 });
        await expect(queuedRow(page, last)).toBeInViewport();
      });
    } finally {
      await agent.cleanup();
    }
  });

  test("Send now while scrolled up pins the promoted message and clears the scroll button", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const workspace = await seedWorkspace({ repoPrefix: "queue-handoff-" });
    try {
      const agent = await createSettledMockAgent(
        workspace,
        "Queue handoff",
        undefined,
        "one-minute-stream",
      );
      await appendSettledTimelineTurns(workspace.client, agent, 10);
      await openAgentRoute(page, { workspaceId: agent.workspaceId, agentId: agent.id });
      await expectComposerVisible(page);
      await expectAgentIdle(page);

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

      await sendQueuedMessageNow(page, scrolledPrompt);
      await expectDeliveredOnce(page, scrolledPrompt);
      await expect(
        page.getByTestId("user-message").filter({ hasText: scrolledPrompt }),
      ).toBeInViewport();
      await expect(page.getByTestId("scroll-to-bottom-button")).toHaveCount(0);
      await expectNearBottom(page);
      await cancelAgent(page);
      await expectAgentIdle(page);
    } finally {
      await workspace.cleanup();
    }
  });
});

test.describe("Composer diff stat and review feedback", () => {
  test.use({ hasTouch: true });

  test("composer diff stat reveals Changes, then opens the diff in the configured side pane", async ({
    page,
  }) => {
    await page.addInitScript((settingsKey) => {
      localStorage.setItem(settingsKey, JSON.stringify({ openInSidePane: { diffs: true } }));
    }, APP_SETTINGS_KEY);
    const workspace = await seedChangedAgent("composer-diff-stat-side-");
    try {
      await page.setViewportSize({ width: 1900, height: 900 });
      await openAgentRoute(page, {
        workspaceId: workspace.workspaceId,
        agentId: workspace.agentId,
      });

      const pill = composerChangesPill(page);
      await expect(pill).toBeVisible({ timeout: 30_000 });
      await expect(pill).toContainText("+2");
      await expect(pill).toContainText("-0");
      await revealComposerChangesInExplorer(page);
      await openComposerDiff(page);

      const sidePane = page
        .locator('[data-testid^="workspace-pane-"]')
        .filter({ visible: true })
        .filter({ has: page.getByTestId("working-diff-panel") });
      await expect(sidePane.getByTestId("workspace-tab-working_diff")).toBeVisible({
        timeout: 30_000,
      });
      await expect(sidePane.getByTestId("working-diff-panel")).toBeVisible({ timeout: 30_000 });
      await expect(visibleMainPane(page).getByTestId("working-diff-panel")).toHaveCount(0);

      await test.step("Explorer navigation does not replace the side pane", async () => {
        await openFilesPanel(page);
        await expect(page.getByTestId("workspace-explorer-sidebar")).toContainText("Files");
        await pill.click();
        await expect(sidePane.getByTestId("working-diff-panel")).toBeVisible();
        await expect(page.getByTestId("workspace-tab-working_diff")).toHaveCount(1);
      });
    } finally {
      await workspace.cleanup();
    }
  });

  test("diff-stat opening, inline and compact review comments, single-agent feedback, and zero-tab guard", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const workspace = await seedChangedAgent("composer-diff-stat-journey-");
    try {
      await test.step("compact diff-stat pill opens compact explorer instead of a Changes tab", async () => {
        await page.setViewportSize({ width: 390, height: 844 });
        await openAgentRoute(page, {
          workspaceId: workspace.workspaceId,
          agentId: workspace.agentId,
        });
        await expect(page.getByTestId("compact-shell")).toBeVisible();
        const closeExplorer = page
          .getByTestId("workspace-explorer-sidebar")
          .getByRole("button", { name: "Close Explorer sidebar" });
        await expect(closeExplorer).not.toBeInViewport();
        await page.getByTestId("composer-diff-stat-pill").click();
        await expect(closeExplorer).toBeInViewport({ timeout: 30_000 });
        await expect(
          page.getByTestId("changes-header").filter({ visible: true }).first(),
        ).toBeVisible({ timeout: 30_000 });
        await expect(page.getByTestId("workspace-tab-working_diff")).toHaveCount(0);
      });

      await test.step("wide diff-stat reveals Changes then opens diff in focused pane by default", async () => {
        await openReviewDiff(page, workspace);
        const mainPane = visibleMainPane(page);
        await expect(mainPane.getByTestId("workspace-tab-working_diff")).toBeVisible({
          timeout: 30_000,
        });
        await expect(mainPane.getByTestId("working-diff-panel")).toBeVisible({ timeout: 30_000 });
        await expect(
          page.locator('[data-testid^="workspace-pane-"]').filter({ visible: true }),
        ).toHaveCount(1);
      });

      await test.step("compact review comments save, edit, cancel, and persist across reload", async () => {
        await showCompactLayout(page);
        await tapFirstAddedDiffLine(page);
        await expectCompactCommentSheet(page);
        await saveReviewComment(page, "  Please simplify this.  ");
        await expectSavedReview(page, "Please simplify this.");
        await editSavedReview(page, "Please simplify this.");
        await fillReviewComment(page, "Discard this edit");
        await cancelReviewComment(page);
        await expectSavedReview(page, "Please simplify this.");
        await editSavedReview(page, "Please simplify this.");
        await saveReviewComment(page, "Updated comment");
        await expectSavedReview(page, "Updated comment");

        await tapFirstAddedDiffLine(page);
        await fillReviewComment(page, "Discard new comment");
        await cancelReviewComment(page);
        await expectReviewAbsent(page, "Discard new comment");
        await reloadReview(page);
        await expectSavedReview(page, "Updated comment");
      });

      await test.step("wide review comments retain inline editing and composer still sends the review", async () => {
        await showWideLayout(page);
        await editSavedReview(page, "Updated comment");
        await expectInlineCommentEditor(page);
        await cancelReviewComment(page);
        await expectSavedReview(page, "Updated comment");

        await sendReviewThroughComposer(page, workspace.agentId);
        await selectDiffTab(page);
        await expectReviewAbsent(page, "Updated comment");

        await tapFirstAddedDiffLine(page);
        await expectInlineCommentEditor(page);
        await saveReviewComment(page, "Wide comment");
        await expectSavedReview(page, "Wide comment");
        await editSavedReview(page, "Wide comment");
        await expectInlineCommentEditor(page);
        await cancelReviewComment(page);
        await expectSavedReview(page, "Wide comment");
        await sendReviewThroughComposer(page, workspace.agentId);
        await selectDiffTab(page);
        await expectReviewAbsent(page, "Wide comment");
      });

      await test.step("compact feedback sends directly to the only workspace agent and preserves its composer draft", async () => {
        await selectAgentTab(page, workspace.agentId);
        await fillComposerDraft(page, "Keep this thought");
        await attachFileFromMenu(page, {
          name: "unrelated.txt",
          mimeType: "text/plain",
          buffer: Buffer.from("Unrelated draft attachment"),
        });
        await selectDiffTab(page);
        await showCompactLayout(page);
        await addSavedReview(page, "Please simplify this.");
        await sendFeedback(page, 1);
        await expectFeedbackSent(page, "Composer diff stat");
        await expectReviewAbsent(page, "Please simplify this.");
        await expect(
          page.getByText("Feedback sent to Composer diff stat", { exact: true }),
        ).toHaveCount(0);

        await showWideLayout(page);
        await selectAgentTab(page, workspace.agentId);
        await expectComposerText(page, "Keep this thought");
        await expect(page.getByText("unrelated.txt", { exact: true })).toBeVisible();
        await expect(page.getByTestId("composer-review-attachment-pill")).toHaveCount(0);
      });

      await test.step("zero open agent tabs retain feedback with a disabled reason", async () => {
        await selectDiffTab(page);
        await addSavedReview(page, "Keep until an agent is opened");
        await closeAgentTab(page, workspace.agentId);
        await expectFeedbackUnavailable(page);
        await showCompactLayout(page);
        await expectFeedbackUnavailable(page);
        await expectSavedReview(page, "Keep until an agent is opened");
      });
    } finally {
      await workspace.cleanup();
    }
  });

  test("pending feedback ownership, presentation handoffs, and repeat-submission protection preserve edits", async ({
    page,
  }) => {
    const workspace = await seedChangedAgent("review-pending-ownership-");
    const gate = await gateNextAgentMessage(page);
    try {
      await test.step("feedback pending ownership follows the draft across Diff and compact Changes", async () => {
        await openReviewDiff(page, workspace);
        await showCompactLayout(page);
        await addSavedReview(page, "One draft across surfaces");
        await sendFeedback(page, 1);
        const pending = await gate.waitForNext();

        await revealCompactChanges(page);
        await expect(
          compactReviewSurface(page).getByRole("button", {
            name: "Sending feedback (1)",
            exact: true,
          }),
        ).toBeDisabled();
        expect(gate.requestCount()).toBe(1);
        pending.accept();
        await expectFeedbackSent(page, "Composer diff stat");
        await compactReviewSurface(page)
          .getByRole("button", { name: "Close Explorer sidebar" })
          .click();
      });

      await test.step("an unsaved review survives presentation changes and acknowledgement before Save", async () => {
        await showWideLayout(page);
        await tapFirstAddedDiffLine(page);
        await fillReviewComment(page, "Body across presentations");
        await showCompactLayout(page);
        await expectReviewEditorBody(page, "Body across presentations");
        await showWideLayout(page);
        await expectReviewEditorBody(page, "Body across presentations");
        await saveReviewComment(page, "Body across presentations");

        await sendFeedback(page, 1);
        const pending = await gate.waitForNext();
        await editSavedReview(page, "Body across presentations");
        await fillReviewComment(page, "Keep this unsaved edit");
        pending.accept();
        await expectFeedbackSent(page, "Composer diff stat");
        await expectReviewEditorBody(page, "Keep this unsaved edit");
        await showCompactLayout(page);
        await expectReviewEditorBody(page, "Keep this unsaved edit");
        await saveReviewComment(page, "Keep this unsaved edit");
        await expectSavedReview(page, "Keep this unsaved edit");
      });

      await test.step("pending feedback blocks repeat submission and preserves edits and additions", async () => {
        const requestsBeforeStep = gate.requestCount();
        await sendFeedback(page, 1);
        const pending = await gate.waitForNext();
        expect(pending.request.agentId).toBe(workspace.agentId);
        expect(pending.request.text).toBe("Please address this code review.");
        expect(pending.request.attachments).toMatchObject([
          {
            type: "review",
            cwd: workspace.cwd,
            comments: [
              {
                filePath: "README.md",
                lineNumber: 2,
                body: "Keep this unsaved edit",
                context: { targetLine: { content: "export const one = 1;", newLineNumber: 2 } },
              },
            ],
          },
        ]);
        await expectFeedbackPending(page);

        await editSavedReview(page, "Keep this unsaved edit");
        await saveReviewComment(page, "Edited during send");
        await addSavedReview(page, "Added during send");
        await expectFeedbackPending(page);
        expect(gate.requestCount()).toBe(requestsBeforeStep + 1);

        pending.accept();
        await expectFeedbackSent(page, "Composer diff stat");
        await expectSavedReview(page, "Edited during send");
        await expectSavedReview(page, "Added during send");
        await expectReviewAbsent(page, "Keep this unsaved edit");
      });
    } finally {
      await workspace.cleanup();
    }
  });

  test("saved feedback preserves multi-file navigation and separates matching from orphaned comments", async ({
    page,
  }) => {
    const workspace = await seedMultiFileReview();
    try {
      await test.step("save compact feedback and retain floating actions across file jumps", async () => {
        await openCompactReviewExplorer(page, workspace);
        await addSavedReview(page, "Keep file navigation available", compactReviewSurface(page));
        await expectReviewNavigationReachable(page);

        await jumpToReviewFile(page, "z-last.ts");
        await scrollReviewToLastLine(page);
        await expectReviewNavigationReachable(page);
      });

      await test.step("wide file navigation and feedback remain reachable", async () => {
        await openReviewDiff(page, workspace);
        await navigateWideReviewFile(page, "README.md");
        await expectFeedbackReachable(page);
        await expectSavedReview(page, "Keep file navigation available");
      });

      await test.step("removing a file diff marks its comment unmatched while matching comments still send", async () => {
        await showCompactLayout(page);
        await setReadmeDiff(workspace, false);
        await expectUnmatchedFeedback(page);

        await addSavedReview(page, "Send this matching comment");
        await sendFeedback(page, 1);
        await expectFeedbackSent(page, "Composer diff stat");
        await expectReviewAbsent(page, "Send this matching comment");
        await expectUnmatchedFeedback(page);
      });

      await test.step("restoring the missing diff reveals the unsent orphaned comment", async () => {
        await setReadmeDiff(workspace, true);
        await expectSavedReview(page, "Keep file navigation available");
        await expectFeedbackReachable(page);
      });
    } finally {
      await workspace.cleanup();
    }
  });

  test("only open tabs in this workspace appear in compact and wide recipient menus", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const workspace = await seedChangedAgent("review-feedback-multiple-");
    const other = await seedChangedAgent("review-feedback-other-");
    try {
      const second = await createReviewRecipient(workspace, "Second reviewer");
      const historical = await createReviewRecipient(workspace, "Closed historical agent");
      await test.step("Open two local tabs and a tab in another workspace", async () => {
        await openReviewDiff(page, other);
        await addSavedReview(page, "Other workspace review");
        await openReviewDiff(page, workspace);
        await closeAgentTab(page, historical.id);
        await openAgentRoute(page, { workspaceId: workspace.workspaceId, agentId: second.id });
        await expect(page.getByTestId(`workspace-tab-agent_${second.id}`)).toHaveAttribute(
          "aria-selected",
          "true",
        );
        await selectDiffTab(page);
        await addSavedReview(page, "Review for second agent");
      });
      await test.step("The wide menu includes only local open agents", async () => {
        await expectSavedReview(page, "Review for second agent");
        await sendFeedback(page, 1);
        await expectRecipientMenu(page);
        await dismissRecipientMenu(page);
      });
      await test.step("Escape returns keyboard focus to feedback so the chooser can reopen", async () => {
        await openFeedbackWithKeyboard(page);
        await dismissRecipientMenu(page);
        await expectFeedbackFocused(page);
        await reopenFeedbackWithKeyboard(page);
        await dismissRecipientMenu(page);
        await expectFeedbackFocused(page);
      });
      await test.step("Choose the second agent in the compact menu and stay on the diff", async () => {
        await showCompactLayout(page);
        await sendFeedback(page, 1);
        await expectRecipientMenu(page);
        await chooseFeedbackRecipient(page, "Second reviewer");
        await expectFeedbackSent(page, "Second reviewer");
        await expectReviewAbsent(page, "Review for second agent");
      });
      await test.step("The other workspace's saved review remains", async () => {
        await returnToReviewDiff(page, other);
        await expectSavedReview(page, "Other workspace review");
      });
    } finally {
      await workspace.cleanup();
      await other.cleanup();
    }
  });

  test("failed feedback remains editable and retries through the real provider", async ({
    page,
  }) => {
    const workspace = await seedChangedAgent("review-feedback-retry-", { mockPromptRejections: 1 });
    try {
      await test.step("A provider rejection retains the saved review", async () => {
        await openReviewDiff(page, workspace);
        await showCompactLayout(page);
        await addSavedReview(page, "Initial feedback");
        await sendFeedback(page, 1);
        await expectFeedbackFailure(page);
        await expectSavedReview(page, "Initial feedback");
      });
      await test.step("Edit the retained feedback and retry successfully", async () => {
        await editSavedReview(page, "Initial feedback");
        await saveReviewComment(page, "Corrected feedback");
        await sendFeedback(page, 1);
        await expectFeedbackSent(page, "Composer diff stat");
        await expectReviewAbsent(page, "Corrected feedback");
      });
    } finally {
      await workspace.cleanup();
    }
  });
});

test.describe("Touch composer tracks", () => {
  test.use({ hasTouch: true, isMobile: true });

  test("compact composer scrolls its task, subagent and changes tracks", async ({ page }) => {
    const workspace = await seedChangedAgent("composer-tracks-overflow-");
    try {
      await seedSubagent(
        { client: workspace.client, repoPath: workspace.cwd, workspaceId: workspace.workspaceId },
        { parentId: workspace.agentId, title: "Track child" },
      );
      await page.setViewportSize({ width: 1000, height: 844 });
      await openAgentRoute(page, {
        workspaceId: workspace.workspaceId,
        agentId: workspace.agentId,
      });
      await submitMessageWithButton(page, "emit 1 agent stream updates");
      const tasks = page.getByTestId("agent-task-list-header");
      const subagents = page.getByTestId("subagents-track-header");
      const changes = page.getByTestId("composer-diff-stat-pill");
      await expect(tasks).toBeVisible();
      await expect(subagents).toBeVisible();
      await expect(changes).toBeVisible();
      await page.setViewportSize({ width: 200, height: 844 });
      await expectWorkspaceHeaderVisible(page);
      await expect(tasks).toBeVisible();
      await expect(subagents).toBeVisible();
      await expect(changes).toBeVisible();
      const track = page.getByTestId("composer-track-scroll");
      await swipeComposerTracks(page, "left");
      await expect.poll(() => trackScrollOffset(track)).toBeGreaterThan(0);
      await swipeComposerTracks(page, "right");
      await expect.poll(() => trackScrollOffset(track)).toBeLessThanOrEqual(1);
      await swipeComposerTracks(page, "left");
      await expect.poll(() => trackScrollOffset(track)).toBeGreaterThan(0);
      const sidebarSearch = page.getByTestId("sidebar-search");
      await expect(sidebarSearch).not.toBeInViewport();
      await expect(page.getByTestId("workspace-explorer-sidebar")).not.toBeInViewport();
      await page.getByRole("button", { name: "Open menu" }).click();
      await expect(sidebarSearch).toBeInViewport({ ratio: 1 });
      await expect(page.getByTestId("sidebar-close")).toHaveCount(0);
      await waitForSettledPosition(sidebarSearch);
      await swipeTouchHorizontal(page, { startX: 180, endX: 10, y: 400, steps: 8 });
      await expect(sidebarSearch).not.toBeInViewport();
      await expect(changes).toBeInViewport();
      await changes.click();
      await expect(
        page.getByTestId("changes-header").filter({ visible: true }).first(),
      ).toBeVisible();
    } finally {
      await workspace.cleanup();
    }
  });
});

test("the draft model picker follows composer plugin account availability", async ({ page }) => {
  const pluginId = "draft-model-availability";
  await page.setViewportSize({ width: 1600, height: 900 });
  await withInstalledDirectoryPlugins(
    [
      {
        id: pluginId,
        source: `
        import { useEffect } from "react";
        import { useComposer } from "@getpaseo/plugin/client";
        import { Action } from "@getpaseo/plugin/client/ui";

        const accountKey = "draft-model-availability.account";

        function Account() {
          const composer = useComposer();
          const limited = composer.agent.metadata[accountKey] === "limited";
          return <Action
            title={limited ? "Use primary account" : "Use limited account"}
            icon="User"
            onPress={() => composer.setMetadata({ [accountKey]: limited ? null : "limited" })}
          />;
        }

        function Availability() {
          const composer = useComposer();
          const limited = composer.agent.metadata[accountKey] === "limited";
          const register = composer.registerModelAvailability;
          useEffect(() => {
            if (limited) return register?.({ provider: "mock", modelIds: ["ten-second-stream"] });
          }, [limited, register]);
          return null;
        }

        export default function contribute(client) {
          return client.addComposerItem({ id: "account", Component: Account, ModelAvailability: Availability });
        }
      `,
      },
    ],
    async () => {
      const workspace = await seedWorkspace({ repoPrefix: "model-availability-" });
      try {
        await page.goto("/");
        await approveClientPluginsInUi(page, [pluginId]);
        await gotoWorkspace(page, workspace.workspaceId);
        await clickNewChat(page);

        const picker = page
          .getByRole("button", { name: /^Select model/ })
          .filter({ visible: true });
        const search = page.getByPlaceholder(/Search (all )?models/).filter({ visible: true });
        const allowed = page
          .getByTestId("model-row-mock-ten-second-stream")
          .filter({ visible: true });
        const other = page
          .getByTestId("model-row-mock-thirty-minute-stream")
          .filter({ visible: true });
        const showModels = async () => {
          await picker.click();
          await search.fill("stream");
          await expect(allowed).toBeVisible();
        };

        await showModels();
        await expect(other).toBeVisible();
        await other.click();
        await expect(picker).toHaveAccessibleName("Select model (Thirty minute stream)");

        await page.getByRole("button", { name: "Use limited account", exact: true }).click();
        await expect(
          page.getByText("Choose a model available for the current configuration."),
        ).toBeVisible();
        await showModels();
        await expect(other).toHaveCount(0);
        await allowed.click();
        await expect(picker).toHaveAccessibleName("Select model (Ten second stream)");

        await page.getByRole("button", { name: "Use primary account", exact: true }).click();
        await showModels();
        await expect(other).toBeVisible();
      } finally {
        await workspace.cleanup();
      }
    },
  );
});
