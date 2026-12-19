import { expect, test } from "../support/fixtures";
import {
  expectChatHistoryAttachment,
  forkMostRecentAssistantTurnToNewTab,
  observeForkAttachment,
} from "../support/helpers/assistant-fork";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import {
  verifyChatFooterItemsJourney,
  verifyNullChatFooterKeepsEmptyMessage,
} from "../support/helpers/plugin-chat-footer";
import {
  ASSISTANT_TEXT,
  withTimelinePlugin,
  viewInlineThinkingExample,
  requestPluginTimeline,
  interactWithStreamingCard,
  expectWholeCompletedCard,
  expectBothConsecutiveTools,
  trackPluginChatRecovery,
  trackTimelineNativeRowSamples,
  reconnectPluginChat,
  withRepeatedOutputTimeline,
  readOldestPluginReplacement,
  expectOldestPluginReplacementReadable,
  SAMPLE_COMMAND,
  withCommandTimelinePlugin,
} from "../support/helpers/plugin-timeline";

test("a plugin timeline card wraps and copies a long command title", async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await page.context().grantPermissions(["clipboard-read"]);
  const readClipboard = () => page.evaluate(() => navigator.clipboard.readText());
  await withCommandTimelinePlugin(page, async () => {
    const card = page.getByTestId("sample-command-evidence");
    const title = card.getByTestId("sample-command-title");
    for (const width of [390, 1100]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(title).toHaveText(SAMPLE_COMMAND);
      const screenshot = info.outputPath(`command-card-${width}.png`);
      await card.screenshot({ path: screenshot });
      await info.attach(`command-card-${width}`, { path: screenshot, contentType: "image/png" });
      const layout = await title.evaluate((element) => {
        const row = element.parentElement!;
        const range = document.createRange();
        range.selectNodeContents(element);
        const lines = new Set<number>();
        for (const rect of range.getClientRects()) lines.add(rect.top);
        const rowRight = row.getBoundingClientRect().right;
        const textRight = range.getBoundingClientRect().right;
        return { overflow: Math.round(textRight - rowRight), lines: lines.size };
      });
      await info.attach(`command-layout-${width}`, {
        body: JSON.stringify(layout),
        contentType: "application/json",
      });
      expect(
        layout.overflow,
        `text pixels past the row's right edge at ${width}px`,
      ).toBeLessThanOrEqual(1);
      expect(layout.lines).toBeGreaterThan(1);
    }
    await title.evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
    });
    await page.keyboard.press("ControlOrMeta+c");
    await expect.poll(readClipboard).toBe(SAMPLE_COMMAND);

    for (const id of ["short-title", "single-line", "code", "no-wrap"]) {
      const heightInLines = await card.getByTestId(`sample-${id}`).evaluate((element) => {
        return (
          element.getBoundingClientRect().height /
          Number.parseFloat(getComputedStyle(element).lineHeight)
        );
      });
      expect(heightInLines, id).toBe(1);
    }
    const codeScroll = card.getByTestId("sample-code-scroll");
    expect(
      await codeScroll.evaluate((element) => element.scrollWidth - element.clientWidth),
    ).toBeGreaterThan(0);
    const noWrap = card.getByTestId("sample-no-wrap");
    expect(
      await noWrap.evaluate((element) => element.scrollWidth - element.clientWidth),
    ).toBeGreaterThan(0);
  });
});

test("assistant plugin receives the whole streaming message across desktop and compact viewports and keeps footer actions", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1100, height: 900 });
  const gate = await installDaemonWebSocketGate(page);
  const forkAttachment = observeForkAttachment(page);
  await withTimelinePlugin(page, info, "assistant", async (agent) => {
    await requestPluginTimeline(agent);
    await interactWithStreamingCard(page);
    await agent.client.waitForFinish(agent.agentId, 30_000);
    await expectWholeCompletedCard(page);

    await test.step("plugin-transformed reply keeps copy, fork, and turn duration in its footer", async () => {
      const footer = page.getByTestId("turn-footer").last();
      await expect(footer).toBeVisible();
      await expect(footer.getByRole("button", { name: "Copy turn" })).toBeVisible();
      await expect(footer.getByRole("button", { name: "Fork chat from here" })).toBeVisible();
      await expect(footer.getByText(/^Worked for /)).toBeVisible();
    });

    // Local state is checked during growth; the viewport remounts on the history handoff.
    const recovery = trackPluginChatRecovery(page);
    // A chat with a cached cursor answers current and never fetches, so hold the subscribe itself.
    gate.holdNextClientRequest("agent.timeline.set_subscription.request");
    await page.reload({ waitUntil: "domcontentloaded" });
    await gate.waitForHeldClientRequest();
    await recovery.expectCatalogWithoutRetransmission();
    gate.releaseHeldClientRequest();
    await expectWholeCompletedCard(page);
    await recovery.expectRecoveredWithoutRetransmission();
    recovery.reset();
    await reconnectPluginChat(page, gate);
    await recovery.expectRecoveredWithoutRetransmission();
    await expectWholeCompletedCard(page);

    await test.step("renders the completed plugin card at compact width", async () => {
      await page.setViewportSize({ width: 390, height: 900 });
      await expectWholeCompletedCard(page);
      await page.setViewportSize({ width: 1100, height: 900 });
    });

    await test.step("forking the plugin-transformed turn carries the assistant text", async () => {
      await forkMostRecentAssistantTurnToNewTab(page);
      await expectChatHistoryAttachment(page);
      expect(await forkAttachment.waitForText()).toContain(ASSISTANT_TEXT);
    });
  });
});

test("Overview preserves both consecutive tool plugin cards", async ({ page }, info) => {
  await withTimelinePlugin(page, info, "tools", async (agent) => {
    await requestPluginTimeline(agent);
    await agent.client.waitForFinish(agent.agentId, 30_000);
    await expectBothConsecutiveTools(page);
    await page.reload({ waitUntil: "domcontentloaded" });
    await expectBothConsecutiveTools(page);
  });
});

test("inline-thinking example renders a streamed thought through host UI", async ({
  page,
}, info) => {
  await viewInlineThinkingExample(page, info);
});

test("keeps older plugin replacements readable when source messages reuse local output IDs", async ({
  page,
}, info) => {
  await withRepeatedOutputTimeline(page, info, async () => {
    await readOldestPluginReplacement(page);
    await expectOldestPluginReplacementReadable(page);
    await page.reload({ waitUntil: "domcontentloaded" });
    await readOldestPluginReplacement(page);
    await expectOldestPluginReplacementReadable(page);
  });
});

test("null-returning addChatFooterItem keeps empty-chat message in archived chat", async ({
  page,
}) => {
  await verifyNullChatFooterKeepsEmptyMessage(page);
});

test("multi-plugin addChatFooterItem scrolls, preserves anchoring, isolates errors, and works in AgentChat", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1100, height: 900 });
  await verifyChatFooterItemsJourney(page);
});

test("holds cached source rows until a delayed plugin catalog arrives", async ({ page }, info) => {
  const gate = await installDaemonWebSocketGate(page);
  const nativeRows = await trackTimelineNativeRowSamples(page);
  await withTimelinePlugin(page, info, "assistant", async (agent) => {
    await requestPluginTimeline(agent);
    await agent.client.waitForFinish(agent.agentId, 30_000);
    await expectWholeCompletedCard(page);
    gate.holdPluginCatalogResponses();
    try {
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect.poll(() => gate.hasHeldPluginCatalogResponse()).toBe(true);
      await page.waitForTimeout(1000);
      await info.attach("catalog-delayed", {
        body: await page.screenshot(),
        contentType: "image/png",
      });
      await nativeRows.expectNoSourceRowsAppeared(info);
    } finally {
      gate.releaseHeldPluginCatalogResponses();
    }
    await expect(
      page.getByRole("heading", { name: /^Assistant (streaming|complete)$/ }),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Card clicks 0", exact: true })).toBeVisible();
    await expect(page.getByTestId("assistant-message")).toHaveCount(0);
    await info.attach("catalog-released", {
      body: await page.screenshot(),
      contentType: "image/png",
    });
  });
});
