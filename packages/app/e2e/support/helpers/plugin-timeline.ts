import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, type Page, type TestInfo } from "@playwright/test";
import { expectChatHistoryAttachment } from "./assistant-fork";
import { approveClientPluginsInUi } from "./plugin-execution-approval";
import { copyPluginExample, pluginRequirements } from "./plugin-fixture";
import { connectNewWorkspaceDaemonClient } from "./new-workspace";
import { openAgentRoute, seedMockAgentWorkspace, type MockAgentWorkspace } from "./mock-agent";
import { installDaemonWebSocketGate } from "./daemon-websocket-gate";
import { expectReconnectingToastVisible } from "./workspace-ui";
import { userScrollsTimelineToHistoryStart } from "./timeline-pagination";
import { createWsTextFrameDecoder } from "./ws-frames";
import { expectFileTabOpen } from "./file-explorer";

const PLUGIN_ID = "timeline-transform-e2e";

/** Observe the app's real socket, including fresh sockets after a reload. */
export function trackPluginChatRecovery(page: Page) {
  const messages: {
    type: string;
    payload?: { plugins?: { id: string; clientBundle?: string }[] };
  }[] = [];
  page.on("websocket", (socket) => {
    const collectWith = (decode: (payload: string | Buffer) => string | null) => {
      return ({ payload }: { payload: string | Buffer }) => {
        const text = decode(payload);
        if (text === null) return;
        try {
          const frame = JSON.parse(text);
          if (frame.type === "session") messages.push(frame.message);
        } catch {
          // ignore non-JSON frames
        }
      };
    };
    socket.on("framesent", collectWith(createWsTextFrameDecoder()));
    socket.on("framereceived", collectWith(createWsTextFrameDecoder()));
  });
  return {
    reset() {
      messages.length = 0;
    },
    async expectCatalogWithoutRetransmission() {
      await expect
        .poll(() =>
          messages.some(
            (message) =>
              message.type === "plugin.catalog.get.response" &&
              message.payload?.plugins?.some((plugin) => plugin.id === PLUGIN_ID),
          ),
        )
        .toBe(true);
      const entry = messages
        .find((message) => message.type === "plugin.catalog.get.response")
        ?.payload?.plugins?.find((plugin) => plugin.id === PLUGIN_ID);
      expect(entry).toBeDefined();
      expect(entry).not.toHaveProperty("clientBundle");
    },
    async expectRecoveredWithoutRetransmission() {
      await this.expectCatalogWithoutRetransmission();
      await expect
        .poll(() =>
          messages.some(
            (message) =>
              message.type === "fetch_agent_timeline_response" ||
              message.type === "agent.timeline.set_subscription.response",
          ),
        )
        .toBe(true);
    },
  };
}

export async function reconnectPluginChat(
  page: Page,
  gate: Awaited<ReturnType<typeof installDaemonWebSocketGate>>,
) {
  await gate.drop();
  await gate.waitForBlockedConnection();
  await expectReconnectingToastVisible(page);
  gate.restore();
}
export const ASSISTANT_TEXT =
  "Skill header\n\n# Instructions\n\nRead every paragraph and preserve the full message while this response is still streaming.";

const CLIENT_SOURCE = `import React, { useState } from "react";
import { Text, View, Pressable } from "react-native";
import { z } from "zod";
import { ForkMenu } from "@getpaseo/plugin/client/ui";

function Card({ item }) {
  const [count, setCount] = useState(0);
  return <View>
    <Text accessibilityRole="header">{item.data.label + " " + item.data.phase}</Text>
    <Text>{item.data.text}</Text>
    <ForkMenu testID="plugin-reply-fork" />
    <Pressable accessibilityRole="button" onPress={() => setCount(count + 1)}>
      <Text>{"Card clicks " + count}</Text>
    </Pressable>
  </View>;
}

export default function contribute(client) {
  for (const itemType of ["assistant_message", "tool_call"]) {
    client.addTimelineTransformer({
      id: itemType.replaceAll("_", "-"),
      query: { itemType },
      transform({ item, phase }) {
        return { items: [{ type: "plugin", kind: "card", version: 1, data: {
          label: item.type === "tool_call" ? "Tool " + item.name : "Assistant",
          text: item.type === "tool_call" ? item.callId : item.text,
          phase,
        } }] };
      },
    });
  }
  client.addTimelineRenderer({
    kind: "card", version: 1,
    schema: z.object({ label: z.string(), text: z.string(), phase: z.enum(["streaming", "complete"]) }),
    Component: Card,
  });
  return () => {};
}`;

export const PROMPT_PLUGIN_ID = "timeline-prompt-e2e";
export const POPOVER_PLUGIN_ID = "timeline-popover-e2e";

function promptClientSource(prompts?: readonly string[]): string {
  return `import React from "react";
import { Text, View } from "react-native";
import { z } from "zod";

const selectedPrompts = ${JSON.stringify(prompts ?? null)};

function PromptCard({ item }) {
  return <View testID="plugin-prompt"><Text>{item.data.text}</Text></View>;
}

export default function contribute(client) {
  client.addTimelineTransformer({
    id: "prompt",
    query: { itemType: "user_message" },
    transform({ item }) {
      if (selectedPrompts && !selectedPrompts.includes(item.text)) return undefined;
      return { items: [{ type: "plugin", kind: "prompt", version: 1, data: { text: item.text } }] };
    },
  });
  client.addTimelineRenderer({
    kind: "prompt", version: 1,
    schema: z.object({ text: z.string() }),
    Component: PromptCard,
  });
  return () => {};
}`;
}

export async function withDirectoryPlugin(options: {
  pluginId: string;
  source: string;
  run: () => Promise<void>;
}): Promise<void> {
  const { pluginId, source, run } = options;
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-timeline-plugin-"));
  const pluginClient = await connectNewWorkspaceDaemonClient({ ownProjects: false });
  const previous = await pluginClient.getDaemonConfig();
  try {
    await writeFile(
      path.join(directory, "paseo-plugin.json"),
      JSON.stringify({ id: pluginId, requirements: pluginRequirements }),
    );
    await writeFile(path.join(directory, "index.client.tsx"), source);
    await pluginClient.patchDaemonConfig({ pluginsEnabled: true });
    await pluginClient.installDirectoryPlugin(directory);
    await run();
  } finally {
    await pluginClient.removePlugin(pluginId);
    await pluginClient.patchDaemonConfig({
      pluginsEnabled: previous.config.pluginsEnabled ?? false,
    });
    await pluginClient.close();
    await rm(directory, { recursive: true, force: true });
  }
}

export async function withTimelinePlugin(
  page: Page,
  info: TestInfo,
  mode: "assistant" | "tools",
  run: (agent: MockAgentWorkspace) => Promise<void>,
): Promise<void> {
  info.setTimeout(120_000);
  await page.addInitScript(() => {
    localStorage.setItem(
      "@paseo:app-settings",
      JSON.stringify({ chatDisplay: "collapseToolCalls" }),
    );
  });
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "timeline-plugin-",
    title: "Timeline plugin regression",
    model: mode === "assistant" ? "e2e-fast-stream" : "ten-second-stream",
    featureValues:
      mode === "assistant"
        ? {
            mockStreamingAssistantResponse: ASSISTANT_TEXT,
            mockStreamingAssistantIntervalMs: 120,
          }
        : {},
  });
  try {
    await withDirectoryPlugin({
      pluginId: PLUGIN_ID,
      source: CLIENT_SOURCE,
      run: async () => {
        try {
          await openAgentRoute(page, agent);
          await approveClientPluginsInUi(page, [PLUGIN_ID]);
          await expect(
            page.getByRole("textbox", { name: "Message agent..." }).first(),
          ).toBeVisible();
          await run(agent);
          await info.attach("timeline-plugin", {
            body: await page.screenshot({ path: info.outputPath("timeline-plugin.png") }),
            contentType: "image/png",
          });
        } catch (error) {
          await info.attach("timeline-before-cleanup", {
            body: await page.screenshot({ path: info.outputPath("timeline-before-cleanup.png") }),
            contentType: "image/png",
          });
          throw error;
        }
      },
    });
  } finally {
    await agent.cleanup();
  }
}

/** Draws all prompts, or only the selected prompts, as plugin cards. */
export async function withPromptTimelinePlugin(
  run: () => Promise<void>,
  prompts?: readonly string[],
): Promise<void> {
  await withDirectoryPlugin({
    pluginId: PROMPT_PLUGIN_ID,
    source: promptClientSource(prompts),
    run,
  });
}

export const SAMPLE_COMMAND = "grep -E '^(" + "sample_event_".repeat(18) + "|example)$'";

const COMMAND_PLUGIN_ID = "timeline-command-e2e";
const COMMAND_CLIENT_SOURCE = `import React from "react";
import { Icon } from "@getpaseo/plugin/client/ui";
import { ScrollView, Text, View } from "react-native";
import { z } from "zod";

const header = { flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0 };
const title = { fontSize: 13, lineHeight: 18, fontWeight: "600", flexShrink: 1 };

function CommandCard({ item, theme }) {
  const command = item.data.command;
  const text = { ...title, color: theme.colors.foreground };
  return <View testID="sample-command-evidence" style={{ padding: 12, backgroundColor: theme.colors.surface0 }}>
    <View style={{ maxWidth: 520, minWidth: 0, gap: 6, padding: 12, borderWidth: 1, borderRadius: 8, borderColor: theme.colors.border }}>
      <View style={header}>
        <Icon name="ShieldAlert" size={14} color={theme.colors.foregroundMuted} />
        <Text testID="sample-command-title" selectable style={text}>{command}</Text>
      </View>
      <Text style={{ color: theme.colors.foregroundMuted }}>Review the sample command.</Text>
      <View style={header}>
        <Icon name="ShieldAlert" size={14} color={theme.colors.foregroundMuted} />
        <Text testID="sample-short-title" style={text}>Review command</Text>
      </View>
      <Text testID="sample-single-line" numberOfLines={1} style={text}>{command}</Text>
      <ScrollView horizontal testID="sample-code-scroll">
        <Text testID="sample-code" selectable style={{ ...text, fontFamily: "monospace", whiteSpace: "pre" }}>{command}</Text>
      </ScrollView>
      <ScrollView horizontal>
        <Text testID="sample-no-wrap" style={{ ...text, whiteSpace: "nowrap", width: 160 }}>{command}</Text>
      </ScrollView>
    </View>
  </View>;
}

export default function contribute(client) {
  client.addTimelineTransformer({
    id: "command",
    query: { itemType: "user_message" },
    transform({ item }) {
      return { items: [{ type: "plugin", kind: "command", version: 1, data: { command: item.text } }] };
    },
  });
  client.addTimelineRenderer({
    kind: "command", version: 1, schema: z.object({ command: z.string() }), Component: CommandCard,
  });
  return () => {};
}`;

export async function withCommandTimelinePlugin(page: Page, run: () => Promise<void>) {
  await withDirectoryPlugin({
    pluginId: COMMAND_PLUGIN_ID,
    source: COMMAND_CLIENT_SOURCE,
    run: async () => {
      const agent = await seedMockAgentWorkspace({
        repoPrefix: "timeline-command-",
        title: "Review command",
        initialPrompt: SAMPLE_COMMAND,
      });
      try {
        await agent.client.waitForFinish(agent.agentId, 30_000);
        await openAgentRoute(page, agent);
        await approveClientPluginsInUi(page, [COMMAND_PLUGIN_ID]);
        await run();
      } finally {
        await agent.cleanup();
      }
    },
  });
}

export async function expectPromptsDrawnByPlugin(page: Page): Promise<void> {
  const timeline = page.locator('[data-testid="agent-chat-scroll"]:visible').first();
  await expect(timeline.getByTestId("plugin-prompt").first()).toBeVisible({ timeout: 30_000 });
  await expect(timeline.getByTestId("user-message")).toHaveCount(0);
}

export async function requestPluginTimeline(agent: MockAgentWorkspace): Promise<void> {
  await agent.client.sendAgentMessage(agent.agentId, "Exercise timeline transforms.");
}

export async function interactWithStreamingCard(page: Page): Promise<void> {
  await expect(page.getByRole("heading", { name: "Assistant streaming", exact: true })).toHaveCount(
    1,
  );
  await page.getByRole("button", { name: "Card clicks 0", exact: true }).click();
  await expect(page.getByText(/Skill header\s+# Instructions/)).toBeVisible();
  await expect(page.getByRole("heading", { name: "Assistant streaming", exact: true })).toHaveCount(
    1,
  );
  await expect(page.getByRole("button", { name: "Card clicks 1", exact: true })).toBeVisible();
  await expect(page.getByTestId("assistant-message")).toHaveCount(0);
}

export async function expectWholeCompletedCard(page: Page): Promise<void> {
  await expect(page.getByRole("heading", { name: "Assistant complete", exact: true })).toHaveCount(
    1,
  );
  await expect(page.getByText(ASSISTANT_TEXT, { exact: true })).toBeVisible();
  await expect(page.getByTestId("assistant-message")).toHaveCount(0);
}

export async function expectBothConsecutiveTools(page: Page): Promise<void> {
  // read and grep are consecutive source calls in the fixture. Overview used to
  // send only the later call to the plugin, so the read card never existed.
  const read = page.getByRole("heading", { name: "Tool read complete", exact: true }).first();
  await read.scrollIntoViewIfNeeded();
  await expect(read).toBeVisible();
  const grep = page.getByRole("heading", { name: "Tool grep complete", exact: true }).first();
  await grep.scrollIntoViewIfNeeded();
  await expect(grep).toBeVisible();
}

/** The row belongs to the virtualized history, not the always-mounted recent window. */
export async function expectVirtualizedPluginPromptVisible(
  page: Page,
  prompt: string,
): Promise<void> {
  const timeline = page.locator('[data-testid="agent-chat-scroll"]:visible').first();
  await expect(
    timeline.locator("[data-index]").getByTestId("plugin-prompt").filter({ hasText: prompt }),
  ).toBeVisible();
}

export async function attachPromptTimelineEvidence(page: Page, info: TestInfo): Promise<void> {
  await info.attach("plugin-outline-jump", {
    body: await page.screenshot({ path: info.outputPath("plugin-outline-jump.png") }),
    contentType: "image/png",
  });
}

const WORKSPACE_PLUGIN_ID = "timeline-workspace-e2e";
const WORKSPACE_CLIENT_SOURCE = `import React from "react";
import { AgentChat, Markdown } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";
import { z } from "zod";

function ChatScreen({ theme, params }) {
  return <View style={{ flex: 1, padding: 16, gap: 12, backgroundColor: theme.colors.surface0 }}>
    <Text style={{ color: theme.colors.foreground }}>{"Screen for workspace " + params.workspaceId}</Text>
    <View style={{ flex: 1, minHeight: 0 }}>
      <AgentChat agentId={params.agentId} composer={false} testID="workspace-card-chat" />
    </View>
  </View>;
}

function Card({ agentId, workspaceId, openScreen, theme }) {
  return <View style={{ padding: 12, gap: 8 }}>
    <Text style={{ color: theme.colors.foreground }}>{"Card workspace " + workspaceId}</Text>
    <Pressable accessibilityRole="button" onPress={() => openScreen({ screenId: "chat", params: { agentId, workspaceId } })}>
      <Text style={{ color: theme.colors.foreground }}>Open card screen</Text>
    </Pressable>
    <Markdown>{"[Open notes](notes.md)"}</Markdown>
  </View>;
}

function Footer({ workspaceId, theme }) {
  return <Text style={{ color: theme.colors.foreground }}>{"Footer workspace " + workspaceId}</Text>;
}

export default function contribute(client) {
  client.addScreen({ id: "chat", title: "Card chat", Component: ChatScreen });
  client.addChatFooterItem({ id: "workspace", Component: Footer });
  client.addTimelineTransformer({
    id: "workspace", query: { itemType: "user_message" },
    transform() {
      return { items: [{ type: "plugin", kind: "workspace", version: 1, data: {} }] };
    },
  });
  client.addTimelineRenderer({ kind: "workspace", version: 1, schema: z.object({}), Component: Card });
  return () => {};
}`;

/**
 * A timeline card opens its plugin's screen, and a workspace file it links to opens from the
 * chat embedded there, where no workspace shell surrounds the row.
 */
export async function followTimelineCardOutOfItsWorkspace(page: Page): Promise<void> {
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "timeline-workspace-",
    title: "Timeline workspace card",
    initialPrompt: "Draw the workspace card.",
  });
  try {
    await writeFile(path.join(agent.cwd, "notes.md"), "Notes opened from a plugin card.\n");
    await agent.client.waitForFinish(agent.agentId, 30_000);
    await withDirectoryPlugin({
      pluginId: WORKSPACE_PLUGIN_ID,
      source: WORKSPACE_CLIENT_SOURCE,
      run: async () => {
        await openAgentRoute(page, agent);
        await approveClientPluginsInUi(page, [WORKSPACE_PLUGIN_ID]);
        const card = `Card workspace ${agent.workspaceId}`;
        await expect(page.getByText(card, { exact: true })).toBeVisible();
        await expect(
          page.getByText(`Footer workspace ${agent.workspaceId}`, { exact: true }),
        ).toBeVisible();

        await page.getByRole("button", { name: "Open card screen" }).click();
        await expect(
          page.getByText(`Screen for workspace ${agent.workspaceId}`, { exact: true }),
        ).toBeVisible();
        const embeddedChat = page.getByTestId("workspace-card-chat");
        await expect(embeddedChat.getByText(card, { exact: true })).toBeVisible();

        await embeddedChat.getByText("Open notes", { exact: true }).click();
        await expectFileTabOpen(page, "notes.md");
        await expect(
          page.getByText("Notes opened from a plugin card.").filter({ visible: true }),
        ).toBeVisible();
      },
    });
  } finally {
    await agent.cleanup();
  }
}

const POPOVER_CLIENT_SOURCE = `import React, { useEffect, useRef } from "react";
import { z } from "zod";

function Preview() {
  const panel = useRef(null);
  useEffect(() => {
    const close = (event) => {
      if (event.key === "Escape" && panel.current.matches(":popover-open")) {
        panel.current.hidePopover();
      }
    };
    document.addEventListener("keydown", close, true);
    return () => document.removeEventListener("keydown", close, true);
  }, []);
  return <div>
    <button onMouseEnter={() => panel.current.showPopover()}>Hover plugin preview</button>
    <div ref={panel} popover="manual" role="dialog" aria-label="Plugin preview">Plugin hover preview</div>
  </div>;
}

export default function contribute(client) {
  client.addTimelineTransformer({
    id: "preview", query: { itemType: "user_message" },
    transform({ item }) {
      if (item.text !== "Show the plugin preview.") return;
      return { items: [{ type: "plugin", kind: "preview", version: 1, data: {} }] };
    },
  });
  client.addTimelineRenderer({
    kind: "preview", version: 1, schema: z.object({}), Component: Preview,
  });
  return () => {};
}`;

/** Installs a timeline preview that owns Escape through the DOM Popover API. */
export async function withPopoverTimelinePlugin(run: () => Promise<void>): Promise<void> {
  await withDirectoryPlugin({
    pluginId: "timeline-popover-e2e",
    source: POPOVER_CLIENT_SOURCE,
    run,
  });
}

export async function expectPluginReplyForkHidden(page: Page): Promise<void> {
  await expect(page.getByTestId("plugin-reply-fork-trigger")).toHaveCount(0);
}

export async function expectPluginReplyForkAvailable(page: Page): Promise<void> {
  const trigger = page.getByTestId("plugin-reply-fork-trigger");
  await expect(trigger).toHaveCount(1);
  await expect(trigger).toBeVisible();
}

export async function forkCompletedPluginReply(
  page: Page,
  info: TestInfo,
  target: "tab" | "workspace",
): Promise<void> {
  const trigger = page.getByTestId("plugin-reply-fork-trigger");
  await expect(trigger).toBeVisible();
  await trigger.click();
  const tabOption = page.getByRole("menuitem", { name: "Fork in a new tab" });
  const workspaceOption = page.getByRole("menuitem", { name: "Fork in a new workspace" });
  await expect(tabOption).toBeVisible();
  await expect(workspaceOption).toBeVisible();
  await expect
    .poll(() =>
      workspaceOption.evaluate((element) => {
        let opacity = 1;
        for (let node: Element | null = element; node; node = node.parentElement) {
          opacity *= Number(getComputedStyle(node).opacity);
        }
        return opacity;
      }),
    )
    .toBe(1);
  await info.attach("plugin-fork-menu", {
    body: await page.screenshot({ path: info.outputPath("plugin-fork-menu.png") }),
    contentType: "image/png",
  });
  await (target === "tab" ? tabOption : workspaceOption).click();
  await expectChatHistoryAttachment(page);
  if (target === "workspace") await expect(page).toHaveURL(/\/new\?.*draftId=/);
}

export async function attemptDroppedPluginReplyForkAndWaitForRecovery(
  page: Page,
  dropped: () => number,
): Promise<void> {
  const trigger = page.getByTestId("plugin-reply-fork-trigger");
  await expect(trigger).toBeVisible();
  await trigger.click();
  await page.getByRole("menuitem", { name: "Fork in a new tab" }).click();
  await expect.poll(dropped).toBe(1);
  await expect(trigger).toHaveAttribute("aria-disabled", "true");
  await expect(page.getByTestId("app-toast-message").first()).toContainText(
    "Timeout waiting for message (15000ms)",
    { timeout: 25_000 },
  );
  await expect(trigger).not.toHaveAttribute("aria-disabled", "true");
}

const THOUGHT =
  "Need to find the scroll container, the layout effect that watches for new messages, and any gesture handler that might fight with programmatic scrolling. Probably a ref on the FlatList plus a near-bottom threshold.";

/** Exercises the maintained inline-thinking renderer against real streamed reasoning. */
export async function viewInlineThinkingExample(page: Page, info: TestInfo): Promise<void> {
  info.setTimeout(120_000);
  const example = await copyPluginExample("inline-thinking");
  const client = await connectNewWorkspaceDaemonClient({ ownProjects: false });
  const previous = await client.getDaemonConfig();
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "inline-thinking-",
    title: "Inline thinking example",
    model: "one-minute-stream",
  });
  try {
    await client.patchDaemonConfig({ pluginsEnabled: true });
    await client.installDirectoryPlugin(example.directory);
    await openAgentRoute(page, agent);
    await approveClientPluginsInUi(page, ["inline-thinking"]);
    await expect(page.getByRole("textbox", { name: "Message agent..." }).first()).toBeVisible();
    await requestPluginTimeline(agent);
    const thought = page.getByText(/^Need to find the scroll container/);
    await expect(thought).toBeVisible({ timeout: 60_000 });
    await expect(thought).not.toHaveText(THOUGHT);
    await info.attach("inline-thinking-streaming", {
      body: await page.screenshot({ path: info.outputPath("inline-thinking-streaming.png") }),
      contentType: "image/png",
    });
    await expect(thought).toHaveText(THOUGHT, { timeout: 30_000 });
  } finally {
    await client.removePlugin("inline-thinking");
    await client.patchDaemonConfig({ pluginsEnabled: previous.config.pluginsEnabled ?? false });
    await client.close();
    await agent.cleanup();
    await example.cleanup();
  }
}

/** Reuse plugin-local IDs across distinct source messages in a real virtualized chat. */
export async function withRepeatedOutputTimeline(
  page: Page,
  info: TestInfo,
  run: () => Promise<void>,
): Promise<void> {
  info.setTimeout(120_000);
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "timeline-local-ids-",
    title: "Repeated plugin output IDs",
  });
  try {
    for (const label of ["First", "Second", "Third"]) {
      await agent.client.sendAgentMessage(
        agent.agentId,
        `${label}: emit 1 coalesced agent stream updates`,
      );
      await agent.client.waitForFinish(agent.agentId, 15_000);
    }
    await withDirectoryPlugin({
      pluginId: "timeline-local-ids",
      source: `import React from "react";
import { Text, View } from "react-native";
import { z } from "zod";
function Row({ item }) {
  return <View style={{ height: item.data.tall ? 120 : 24 }}>
    <Text>{item.data.label}</Text>
  </View>;
}
export default function contribute(client) {
  client.addTimelineTransformer({
    id: "local-ids", query: { itemType: "user_message" },
    transform({ item }) {
      const label = item.text.split(":")[0];
      return { items: Array.from({ length: 60 }, (_, index) => ({
        type: "plugin", id: "part-" + index, kind: "reply", version: 1,
        data: { label: label + " replacement " + index, tall: label === "Second" },
      })) };
    },
  });
  client.addTimelineRenderer({
    kind: "reply", version: 1,
    schema: z.object({ label: z.string(), tall: z.boolean() }), Component: Row,
  });
  return () => {};
}`,
      run: async () => {
        await openAgentRoute(page, agent);
        await approveClientPluginsInUi(page, ["timeline-local-ids"]);
        await expect(page.getByRole("textbox", { name: "Message agent..." }).first()).toBeVisible();
        await run();
      },
    });
  } finally {
    await agent.cleanup();
  }
}

export async function readOldestPluginReplacement(page: Page): Promise<void> {
  await expect(page.getByText("Third replacement 59", { exact: true }).first()).toBeAttached();
  await expect
    .poll(async () => {
      await userScrollsTimelineToHistoryStart(page);
      return page.getByText("First replacement 0", { exact: true }).isVisible();
    })
    .toBe(true);
}

export async function expectOldestPluginReplacementReadable(page: Page): Promise<void> {
  await expect(
    page
      .getByTestId("agent-chat-scroll")
      .locator("[data-index]")
      .getByText("First replacement 0", { exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Message agent..." }).first()).toBeVisible();
  await expect(page.getByText("Paseo crashed", { exact: true })).toHaveCount(0);
}
