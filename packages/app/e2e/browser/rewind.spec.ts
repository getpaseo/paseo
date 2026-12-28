import { unlink } from "node:fs/promises";
import { resolve, sep } from "node:path";
import type { Locator } from "@playwright/test";
import { expect, test, type Page } from "../support/fixtures";
import {
  openAgentRoute,
  seedMockAgentWorkspace,
  type MockAgentWorkspace,
} from "../support/helpers/mock-agent";
import {
  closeCommandCenter,
  openCommandCenter,
  selectCommandCenterTab,
} from "../support/helpers/command-center";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import {
  COMPOSER_TEST_IMAGE_BASE64,
  attachComposerTestImage,
  attachFileFromMenu,
  composerLocator,
  expectAttachmentPill,
  expectComposerText,
  expectComposerFocused,
  expectComposerNotFocused,
  expectComposerVisible,
  fillComposerDraft,
  submitMessage,
  submitMessageWithButton,
} from "../support/helpers/composer";
import { readReplicaCache, writeReplicaCache } from "../support/helpers/replica-cache-storage";
import {
  disconnectViewedTimeline,
  releaseHeldCatchUp,
  restoreViewedTimelineHoldingCatchUp,
} from "../support/helpers/timeline-resume";

// UI plumbing contract against the dev mock provider. Real-provider behavior is tested in `daemon-e2e/*-rewind.real.e2e.test.ts`.

async function expectUserMessageCount(page: Page, expected: number): Promise<void> {
  await expect(page.getByTestId("user-message")).toHaveCount(expected);
}

function userMessage(page: Page, text: string): Locator {
  return page.getByTestId("user-message").filter({ hasText: text });
}

async function expectUserMessageVisible(page: Page, text: string): Promise<void> {
  await expect(userMessage(page, text)).toBeVisible();
}

async function selectRewindOption(page: Page, name: string): Promise<void> {
  const option = page.getByRole("menuitem", { name, exact: true });
  // Menus mount offscreen while their anchor and content are measured.
  await expect(option).toBeInViewport({ ratio: 1 });
  await option.click();
}

async function expectAcceptedImage(
  page: Page,
  session: MockAgentWorkspace,
  expectedUserMessageCount?: number,
) {
  await expect(page.getByTestId("user-message").last()).toHaveAttribute("aria-busy", "false");
  await expectTimelineImage(session, expectedUserMessageCount);
}

async function expectTimelineImage(session: MockAgentWorkspace, expectedUserMessageCount?: number) {
  await session.client.waitForFinish(session.agentId);
  const timeline = await session.client.fetchAgentTimeline(session.agentId);
  const userMessages = timeline.entries
    .filter(({ item }) => item.type === "user_message")
    .map(({ item }) => item);
  if (expectedUserMessageCount !== undefined) {
    expect(userMessages).toHaveLength(expectedUserMessageCount);
  }
  const message = userMessages.at(-1);
  const images = message?.type === "user_message" ? message.images : undefined;
  expect(images).toMatchObject([{ mimeType: "image/png" }]);
  return images![0]!;
}

async function rewindMessageWithImage(page: Page, prompt: string): Promise<void> {
  const message = userMessage(page, prompt);
  await expect(message.getByRole("button", { name: "Open image attachment" })).toBeVisible();
  await message.getByRole("button", { name: "Rewind to this message" }).press("Enter");
  await selectRewindOption(page, "Rewind conversation");
}

async function searchRewindActions(page: Page): Promise<Locator> {
  const palette = await openCommandCenter(page);
  await selectCommandCenterTab(palette, "Actions");
  await palette.getByRole("textbox").fill("rewind last turn");
  return palette;
}

function rewindAction(palette: Locator, name: string): Locator {
  return palette.getByRole("button", { name: `${name} This action cannot be undone`, exact: true });
}

async function rewriteCachedMessageAsLegacyRow(
  page: Page,
  input: { prompt: string; agentId: string; workspaceId: string },
): Promise<void> {
  await expect
    .poll(async () => {
      const cache = await readReplicaCache(page);
      if (!cache) return false;
      for (const host of cache.hosts ?? []) {
        const hasAgent = host.agents.some(
          (agent) =>
            agent.snapshot &&
            typeof agent.snapshot === "object" &&
            Reflect.get(agent.snapshot, "id") === input.agentId,
        );
        const hasWorkspace = host.workspaces.some(
          (workspace) => workspace.id === input.workspaceId,
        );
        if (!hasAgent || !hasWorkspace) continue;
        for (const timeline of host.timelines) {
          for (const item of timeline.items ?? []) {
            if (
              timeline.agentId === input.agentId &&
              item.kind === "user_message" &&
              item.text === input.prompt &&
              item.messageId
            ) {
              return true;
            }
          }
        }
      }
      return false;
    })
    .toBe(true);

  const cache = await readReplicaCache(page);
  if (!cache) throw new Error("Replica cache was not persisted");
  const cachedMessage = cache.hosts
    ?.flatMap((host) => host.timelines.flatMap((timeline) => timeline.items ?? []))
    .find((item) => item.kind === "user_message" && item.text === input.prompt);
  if (!cachedMessage) throw new Error("Cached user message was not found");
  delete cachedMessage.messageId;
  await writeReplicaCache(page, cache);
}

async function waitForCurrentSubmissionExcludedFromCache(
  page: Page,
  prompt: string,
): Promise<void> {
  await expect
    .poll(async () => {
      const cache = await readReplicaCache(page);
      if (!cache) return false;
      return !cache.hosts
        ?.flatMap((host) => host.timelines.flatMap((timeline) => timeline.items ?? []))
        .some(
          (item) =>
            item.kind === "user_message" &&
            item.text === prompt &&
            typeof item.clientMessageId === "string" &&
            item.messageId === undefined,
        );
    })
    .toBe(true);
}

async function waitForCachedMessageWithoutProviderId(page: Page, prompt: string): Promise<void> {
  await expect
    .poll(async () => {
      const cache = await readReplicaCache(page);
      if (!cache) return false;
      return cache.hosts
        ?.flatMap((host) => host.timelines.flatMap((timeline) => timeline.items ?? []))
        .some(
          (item) =>
            item.kind === "user_message" && item.text === prompt && item.messageId === undefined,
        );
    })
    .toBe(true);
}

async function expectPendingSubmissionNotRestoredAfterReload(page: Page): Promise<void> {
  const prompt = "Keep this cached submission pending.";
  const gate = await installDaemonWebSocketGate(page);
  const session = await seedMockAgentWorkspace({
    repoPrefix: "rewind-current-cache-e2e-",
    title: "Current cache submission e2e",
  });

  try {
    await openAgentRoute(page, session);
    await expectComposerVisible(page);
    gate.holdNextClientRequest("send_agent_message_request");
    await submitMessage(page, prompt);
    await gate.waitForHeldClientRequest();
    await waitForCurrentSubmissionExcludedFromCache(page, prompt);
    await gate.drop();
    await page.reload();

    await expect(userMessage(page, prompt)).toHaveCount(0);
  } finally {
    gate.restore();
    await session.cleanup();
  }
}

test.describe("Rewind sheet", () => {
  test("does not restore a local-only submission from the display cache", async ({ page }) => {
    await expectPendingSubmissionNotRestoredAfterReload(page);
  });

  test("does not invent rewind identity for an ID-less cached message", async ({ page }) => {
    const prompt = "Restore this rewind identity from the legacy cache.";
    const gate = await installDaemonWebSocketGate(page);
    const session = await seedMockAgentWorkspace({
      repoPrefix: "rewind-cache-upgrade-e2e-",
      title: "Rewind cache upgrade e2e",
      initialPrompt: prompt,
    });

    try {
      await openAgentRoute(page, session);
      await expectUserMessageVisible(page, prompt);
      await gate.drop();
      await rewriteCachedMessageAsLegacyRow(page, {
        prompt,
        agentId: session.agentId,
        workspaceId: session.workspaceId,
      });
      await page.reload();
      await waitForCachedMessageWithoutProviderId(page, prompt);

      const restoredMessage = userMessage(page, prompt);
      await expect(restoredMessage).toBeVisible();
      await restoredMessage.hover();
      await expect(restoredMessage.getByTestId("rewind-menu-trigger")).toHaveCount(0);
    } finally {
      gate.restore();
      await session.cleanup();
    }
  });

  test("rewinds from a user message sheet option", async ({ page }) => {
    const firstPrompt = "emit 1 coalesced agent stream updates for first rewind turn.";
    const secondPrompt = "Prepare deleted rewind turn assistant content.";
    const replacementPrompt = "emit 1 coalesced agent stream updates for replacement rewind turn.";
    const session = await seedMockAgentWorkspace({
      repoPrefix: "rewind-e2e-",
      title: "Rewind e2e",
      initialPrompt: firstPrompt,
      model: "ten-second-stream",
    });

    try {
      await session.client.waitForFinish(session.agentId);
      await openAgentRoute(page, session);
      await expectComposerVisible(page);

      await expectUserMessageVisible(page, firstPrompt);
      await expectUserMessageCount(page, 1);
      await submitMessage(page, secondPrompt);
      await expectUserMessageVisible(page, secondPrompt);
      await expect(page.getByText("Cycle 1", { exact: true })).toBeVisible();
      await expectUserMessageCount(page, 2);
      await session.client.waitForFinish(session.agentId);

      await userMessage(page, firstPrompt).hover();
      await page.getByTestId("rewind-menu-trigger").first().click();
      const rewindSheet = page.getByTestId("rewind-menu-content");
      await expect(rewindSheet).toBeVisible();
      await expect(
        rewindSheet.getByText("This action cannot be undone", { exact: true }),
      ).toBeVisible();
      await selectRewindOption(page, "Rewind conversation");

      await expect(page.getByTestId("rewind-menu-content")).toHaveCount(0);
      await expect(userMessage(page, secondPrompt)).toHaveCount(0);
      await expect(page.getByText("Cycle 1", { exact: true })).toHaveCount(0);
      await expectUserMessageCount(page, 0);
      await expectComposerText(page, firstPrompt);
      await expectComposerFocused(page);

      await submitMessage(page, replacementPrompt);
      await expectUserMessageVisible(page, replacementPrompt);
      await expect(userMessage(page, secondPrompt)).toHaveCount(0);
      await expect(page.getByText("Cycle 1", { exact: true })).toHaveCount(0);
      await expectUserMessageCount(page, 1);

      await fillComposerDraft(page, "");
      await composerLocator(page).evaluate((element) => element.blur());
      await userMessage(page, replacementPrompt).hover();
      await page.getByTestId("rewind-menu-trigger").last().click();
      await expect(page.getByTestId("rewind-menu-content")).toBeVisible();
      await selectRewindOption(page, "Rewind files");
      await expect(page.getByTestId("rewind-menu-content")).toHaveCount(0);
      await expectComposerText(page, "");
      await expectComposerNotFocused(page);
      await expectUserMessageCount(page, 1);

      const preservedDraft = "Keep this human draft after rewind.";
      await fillComposerDraft(page, preservedDraft);
      await composerLocator(page).evaluate((element) => element.blur());
      await userMessage(page, replacementPrompt).hover();
      await page.getByTestId("rewind-menu-trigger").last().click();
      await expect(page.getByTestId("rewind-menu-content")).toBeVisible();
      await selectRewindOption(page, "Rewind files");
      await expect(page.getByTestId("rewind-menu-content")).toHaveCount(0);
      await expectComposerText(page, preservedDraft);
      await expectComposerNotFocused(page);
      await expectUserMessageCount(page, 1);

      await fillComposerDraft(page, "");
      await composerLocator(page).evaluate((element) => element.blur());
      await userMessage(page, replacementPrompt).hover();
      await page.getByTestId("rewind-menu-trigger").last().click();
      await expect(page.getByTestId("rewind-menu-content")).toBeVisible();
      await selectRewindOption(page, "Rewind conversation and files");
      await expect(page.getByTestId("rewind-menu-content")).toHaveCount(0);
      await expectComposerText(page, replacementPrompt);
      await expectComposerFocused(page);
      await expectUserMessageCount(page, 0);
    } finally {
      await session.cleanup();
    }
  });

  test("rewinds the latest turn from the Command Center and hides rewind for attachment-only turns", async ({
    page,
  }) => {
    const firstPrompt = "Keep this earlier turn.";
    const latestPrompt = "Edit this latest turn.";
    const session = await seedMockAgentWorkspace({
      repoPrefix: "rewind-command-center-e2e-",
      title: "Command Center rewind",
      initialPrompt: firstPrompt,
    });

    try {
      await session.client.waitForFinish(session.agentId);
      await openAgentRoute(page, session);
      await expectComposerVisible(page);

      await test.step("rewinds the latest turn from the Command Center", async () => {
        await submitMessage(page, latestPrompt);
        await expectUserMessageVisible(page, latestPrompt);
        await session.client.waitForFinish(session.agentId);

        const palette = await searchRewindActions(page);
        await expect(rewindAction(palette, "Rewind files")).toBeVisible();
        await expect(rewindAction(palette, "Rewind conversation and files")).toBeVisible();
        await rewindAction(palette, "Rewind conversation").click();

        await expectUserMessageVisible(page, firstPrompt);
        await expect(userMessage(page, latestPrompt)).toHaveCount(0);
        await expectComposerText(page, latestPrompt);
        await expectComposerFocused(page);
      });

      await test.step("hides rewind when the latest prompt only contains an attachment", async () => {
        const palette = await searchRewindActions(page);
        await expect(rewindAction(palette, "Rewind conversation")).toBeVisible();
        await closeCommandCenter(page);

        await attachComposerTestImage(page);
        await submitMessageWithButton(page, "");
        const imagePrompt = page.getByTestId("user-message").filter({
          has: page.getByRole("button", { name: "Open image attachment" }),
        });
        await expect(imagePrompt).toHaveAttribute("aria-busy", "false");
        await session.client.waitForFinish(session.agentId);

        const reopened = await searchRewindActions(page);
        await expect(reopened.getByText("No matches", { exact: true })).toBeVisible();
      });
    } finally {
      await session.cleanup();
    }
  });

  test("waits for the latest prompt before offering Command Center rewind after reconnect", async ({
    page,
  }) => {
    const cachedPrompt = "Keep the prompt that was visible before reconnect.";
    const latestPrompt = "Rewind the prompt sent while the app was disconnected.";
    const gate = await installDaemonWebSocketGate(page);
    const session = await seedMockAgentWorkspace({
      repoPrefix: "rewind-reconnect-e2e-",
      title: "Rewind after reconnect",
      initialPrompt: cachedPrompt,
    });

    try {
      await session.client.waitForFinish(session.agentId);
      await openAgentRoute(page, session);
      await expectUserMessageVisible(page, cachedPrompt);
      const initialPalette = await searchRewindActions(page);
      await expect(rewindAction(initialPalette, "Rewind conversation")).toBeVisible();
      await closeCommandCenter(page);

      await disconnectViewedTimeline(page, gate);
      await session.client.sendAgentMessage(session.agentId, latestPrompt);
      await session.client.waitForFinish(session.agentId);
      await restoreViewedTimelineHoldingCatchUp(page, gate);

      const palette = await searchRewindActions(page);
      await expect(palette.getByText("No matches", { exact: true })).toBeVisible();
      await releaseHeldCatchUp(page, gate);
      await rewindAction(palette, "Rewind conversation").click();

      await expectUserMessageVisible(page, cachedPrompt);
      await expectComposerText(page, latestPrompt);
    } finally {
      gate.restore();
      await session.cleanup();
    }
  });

  test("restores images and files after rewind with text and attachments only", async ({
    page,
  }) => {
    const session = await seedMockAgentWorkspace({
      repoPrefix: "rewind-attachments-e2e-",
      title: "Rewind attachments",
    });
    try {
      await openAgentRoute(page, session);
      await expectComposerVisible(page);

      const cases = [
        { label: "with text", prompt: "Review these attachments", expectedCount: 1 },
        { label: "attachments only", prompt: "", expectedCount: 2 },
      ];
      for (const { label, prompt, expectedCount } of cases) {
        await test.step(`restores images and files after rewind (${label})`, async () => {
          await attachComposerTestImage(page);
          await attachFileFromMenu(page, {
            name: "notes.txt",
            mimeType: "text/plain",
            buffer: Buffer.from("Review notes"),
          });
          await expect(page.getByTestId("composer-image-attachment-pill")).toBeVisible();
          await expect(page.getByTestId("composer-file-attachment-pill")).toContainText(
            "notes.txt",
          );
          await fillComposerDraft(page, prompt);
          await page.getByRole("button", { name: "Send message", exact: true }).click();
          await expectUserMessageCount(page, expectedCount);
          await expect(page.getByTestId("composer-image-attachment-pill")).toHaveCount(0);
          await expect(page.getByTestId("composer-file-attachment-pill")).toHaveCount(0);
          await expectAcceptedImage(page, session, expectedCount);

          const sentMessage = page.getByTestId("user-message").last();
          await sentMessage.getByText("notes.txt", { exact: true }).hover();
          await sentMessage.getByTestId("rewind-menu-trigger").click();
          await selectRewindOption(page, "Rewind conversation");
          await expect(page.getByTestId("rewind-menu-content")).toHaveCount(0);
          await expectUserMessageCount(page, expectedCount - 1);
          await expectComposerText(page, prompt);
          await expect(page.getByTestId("composer-image-attachment-pill")).toBeVisible();
          await expect(page.getByTestId("composer-file-attachment-pill")).toContainText(
            "notes.txt",
          );

          await page.getByRole("button", { name: "Send message", exact: true }).click();
          await expectUserMessageCount(page, expectedCount);
          await expect(page.getByTestId("user-message").last()).toContainText("notes.txt");
          await expect(
            page
              .getByTestId("user-message")
              .last()
              .getByRole("button", { name: "Open image attachment" }),
          ).toBeVisible();
          await expectAcceptedImage(page, session, expectedCount);
          await expectComposerText(page, "");
          await expect(page.getByTestId("composer-image-attachment-pill")).toHaveCount(0);
          await expect(page.getByTestId("composer-file-attachment-pill")).toHaveCount(0);
        });
      }
    } finally {
      await session.cleanup();
    }
  });

  test("rewinds and restores text when an uploaded image is unreadable", async ({ page }) => {
    const session = await seedMockAgentWorkspace({
      repoPrefix: "rewind-missing-",
      title: "Missing image",
    });
    try {
      const prompt = "Review the missing image.";
      await session.client.sendAgentMessage(session.agentId, prompt, {
        images: [{ data: COMPOSER_TEST_IMAGE_BASE64, mimeType: "image/png" }],
      });
      const image = await expectTimelineImage(session);
      expect(resolve(image.path).startsWith(resolve(process.env.E2E_PASEO_HOME!) + sep)).toBe(true);
      await unlink(image.path);
      await openAgentRoute(page, session);
      await expectComposerVisible(page);
      await userMessage(page, prompt)
        .getByRole("button", { name: "Rewind to this message" })
        .press("Enter");
      await selectRewindOption(page, "Rewind conversation");
      await expect(page.getByTestId("app-toast-message")).toHaveText(
        "Some images could not be restored.",
      );
      await expectUserMessageCount(page, 0);
      await expectComposerText(page, prompt);
      await expect(page.getByTestId("composer-image-attachment-pill")).toHaveCount(0);
    } finally {
      await session.cleanup();
    }
  });

  test("restores a sent image when rewinding after reload", async ({ page }) => {
    const prompt = "Review this image after reloading the chat.";
    const session = await seedMockAgentWorkspace({
      repoPrefix: "rewind-uploaded-image-e2e-",
      title: "Rewind uploaded image",
    });
    try {
      await openAgentRoute(page, session);
      await expectComposerVisible(page);
      await attachComposerTestImage(page);
      await expectAttachmentPill(page, "composer-image-attachment-pill");
      await submitMessageWithButton(page, prompt);
      await expect(
        userMessage(page, prompt).getByRole("button", { name: "Open image attachment" }),
      ).toBeVisible();
      await expectAcceptedImage(page, session);

      await page.reload();
      await expectComposerVisible(page);
      await rewindMessageWithImage(page, prompt);
      await expectComposerText(page, prompt);
      await expect(page.getByTestId("composer-image-attachment-pill")).toBeVisible();

      await submitMessageWithButton(page, prompt);
      await expect(
        userMessage(page, prompt).getByRole("button", { name: "Open image attachment" }),
      ).toBeVisible();
      await expectAcceptedImage(page, session);
    } finally {
      await session.cleanup();
    }
  });

  test("blocks sending a newer prompt during rewind", async ({ page }) => {
    const gate = await installDaemonWebSocketGate(page);
    const session = await seedMockAgentWorkspace({
      repoPrefix: "rewind-send-",
      title: "Rewind in progress",
      initialPrompt: "Earlier prompt",
    });
    try {
      await openAgentRoute(page, session);
      await expectComposerVisible(page);
      await session.client.waitForFinish(session.agentId);
      gate.holdNextClientRequest("agent.rewind.request");
      await rewindAction(await searchRewindActions(page), "Rewind conversation").click();
      await gate.waitForHeldClientRequest();
      await fillComposerDraft(page, "Newer prompt");
      const send = page.getByRole("button", { name: "Send message", exact: true });
      await expect(send).toBeDisabled({ timeout: 3000 });
      gate.releaseHeldClientRequest();
      await expectUserMessageCount(page, 0);
      await expect(send).toBeEnabled();
      await expectComposerText(page, "Newer prompt");
    } finally {
      gate.restore();
      await session.cleanup();
    }
  });

  test("keeps a pending upload separate from the rewound prompt", async ({ page }) => {
    const gate = await installDaemonWebSocketGate(page);
    const session = await seedMockAgentWorkspace({
      repoPrefix: "rewind-upload-",
      title: "Pending upload",
      initialPrompt: "Keep this turn.",
    });
    try {
      await openAgentRoute(page, session);
      await expectComposerVisible(page);
      await session.client.waitForFinish(session.agentId);
      const earlierRewind = userMessage(page, "Keep this turn.").getByRole("button", {
        name: "Rewind to this message",
      });
      await submitMessage(page, "Earlier prompt");
      await expect(userMessage(page, "Earlier prompt")).toHaveAttribute("aria-busy", "false");
      await session.client.waitForFinish(session.agentId);
      gate.holdNextServerMessage("file.upload.response");
      await attachFileFromMenu(page, {
        name: "draft.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("Later file"),
      });
      await gate.waitForHeldServerMessage("file.upload.response");
      await userMessage(page, "Earlier prompt")
        .getByRole("button", { name: "Rewind to this message" })
        .press("Enter");
      await selectRewindOption(page, "Rewind conversation");
      await expect(userMessage(page, "Earlier prompt")).toHaveCount(0);
      // The timeline can remove the message before rewind finishes checking the draft.
      await expect(earlierRewind).toBeEnabled();
      gate.releaseHeldServerMessage("file.upload.response");
      await expectAttachmentPill(page, "composer-file-attachment-pill");
      await expectComposerText(page, "");
    } finally {
      gate.restore();
      await session.cleanup();
    }
  });

  test("preserves an existing draft containing typed text or an uploaded file when rewinding a sent image", async ({
    page,
  }) => {
    const prompt = "Review this image before rewind.";
    const session = await seedMockAgentWorkspace({
      repoPrefix: "rewind-keeps-draft-e2e-",
      title: "Rewind with an existing draft",
    });
    const existingDrafts = [
      {
        name: "typed text",
        text: "Keep this draft.",
        fileCount: 0,
        prepare: (targetPage: Page) => fillComposerDraft(targetPage, "Keep this draft."),
      },
      {
        name: "an uploaded file",
        text: "",
        fileCount: 1,
        prepare: async (targetPage: Page) => {
          await attachFileFromMenu(targetPage, {
            name: "draft.txt",
            mimeType: "text/plain",
            buffer: Buffer.from("Keep this draft file"),
          });
          await expectAttachmentPill(targetPage, "composer-file-attachment-pill");
        },
      },
    ];
    try {
      await openAgentRoute(page, session);
      await expectComposerVisible(page);

      for (const draft of existingDrafts) {
        await test.step(`preserves ${draft.name}`, async () => {
          await attachComposerTestImage(page);
          await expectAttachmentPill(page, "composer-image-attachment-pill");
          await submitMessageWithButton(page, prompt);
          await expectAcceptedImage(page, session);
          await draft.prepare(page);

          await rewindMessageWithImage(page, prompt);
          await expectUserMessageCount(page, 0);
          await expectComposerText(page, draft.text);
          await expect(page.getByTestId("composer-image-attachment-pill")).toHaveCount(0);
          await expect(page.getByTestId("composer-file-attachment-pill")).toHaveCount(
            draft.fileCount,
          );
        });
      }
    } finally {
      await session.cleanup();
    }
  });

  test("surfaces rewind failures without crashing the page", async ({ page }) => {
    const firstPrompt = "emit 1 coalesced agent stream updates for failed rewind turn.";
    const rewindError = "No file checkpoint found for message rewind-failure-e2e.";
    const session = await seedMockAgentWorkspace({
      repoPrefix: "rewind-failure-e2e-",
      title: "Rewind failure e2e",
      initialPrompt: firstPrompt,
      featureValues: {
        mockRewindError: rewindError,
      },
    });

    try {
      await openAgentRoute(page, session);
      await expectComposerVisible(page);

      await expectUserMessageVisible(page, firstPrompt);

      const palette = await searchRewindActions(page);
      await rewindAction(palette, "Rewind conversation").click();
      await expect(page.getByTestId("app-toast-message")).toHaveText(rewindError);

      await userMessage(page, firstPrompt).hover();
      await page.getByTestId("rewind-menu-trigger").first().click();
      const rewindSheet = page.getByTestId("rewind-menu-content");
      await expect(rewindSheet).toBeVisible();
      await expect(
        rewindSheet.getByText("This action cannot be undone", { exact: true }),
      ).toBeVisible();
      await page.getByTestId("rewind-menu-conversation").click();

      await expect(page.getByTestId("app-toast-message")).toHaveText(rewindError);
      await expect(page.getByText("Uncaught Error")).toHaveCount(0);

      await userMessage(page, firstPrompt).hover();
      await page.getByTestId("rewind-menu-trigger").first().click();
      await expect(page.getByTestId("rewind-menu-content")).toBeVisible();
    } finally {
      await session.cleanup();
    }
  });
});
