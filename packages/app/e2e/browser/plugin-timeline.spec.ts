import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "../support/fixtures";
import {
  expectChatHistoryAttachment,
  forkMostRecentAssistantTurnToNewTab,
  observeForkAttachment,
} from "../support/helpers/assistant-fork";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import { expectFileTabOpen } from "../support/helpers/file-explorer";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import {
  verifyChatFooterItemsJourney,
  verifyNullChatFooterKeepsEmptyMessage,
} from "../support/helpers/plugin-chat-footer";
import {
  ASSISTANT_TEXT,
  withDirectoryPlugin,
  withTimelinePlugin,
  viewInlineThinkingExample,
  requestPluginTimeline,
  interactWithStreamingCard,
  expectWholeCompletedCard,
  expectBothConsecutiveTools,
  trackPluginChatRecovery,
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

test("timeline renderer opens a workspace file in the stream's file pane", async ({ page }) => {
  const openFileSource = `import React from "react";
import { Pressable, Text } from "react-native";
import { z } from "zod";

function FileCard({ openFile }) {
  return (
    <Pressable
      accessibilityRole="button"
      disabled={!openFile}
      onPress={() => openFile?.({ path: "docs/report.md", lineStart: 2, lineEnd: 3 })}
    >
      <Text>Open timeline file</Text>
    </Pressable>
  );
}

export default function contribute(client) {
  client.addTimelineTransformer({
    id: "open-file",
    query: { itemType: "assistant_message" },
    transform({ phase }) {
      if (phase !== "complete") return undefined;
      return { items: [{ type: "plugin", kind: "open-file-card", version: 1, data: { ready: true } }] };
    },
  });
  client.addTimelineRenderer({
    kind: "open-file-card",
    version: 1,
    schema: z.object({ ready: z.boolean() }),
    Component: FileCard,
  });
  return () => {};
}`;

  const agent = await seedMockAgentWorkspace({
    repoPrefix: "timeline-open-file-",
    title: "Timeline open file",
  });
  try {
    await mkdir(path.join(agent.cwd, "docs"), { recursive: true });
    await writeFile(
      path.join(agent.cwd, "docs/report.md"),
      "Line 1\nTarget timeline line\nLine 3\n",
    );
    await withDirectoryPlugin({
      pluginId: "timeline-open-file-e2e",
      source: openFileSource,
      run: async () => {
        await openAgentRoute(page, agent);
        await expect(page.getByRole("textbox", { name: "Message agent..." }).first()).toBeVisible();
        await requestPluginTimeline(agent);
        await agent.client.waitForFinish(agent.agentId, 30_000);
        const button = page.getByRole("button", { name: "Open timeline file", exact: true });
        await expect(button).toBeVisible();
        await expect(button).toBeEnabled();
        await button.click();
        await expectFileTabOpen(page, "docs/report.md");
        await expect(page.getByText("Target timeline line", { exact: false })).toBeVisible();
      },
    });
  } finally {
    await agent.cleanup();
  }
});
