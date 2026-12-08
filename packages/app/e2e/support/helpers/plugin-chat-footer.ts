import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, type Page } from "@playwright/test";
import { openSessions } from "./archive-tab";
import { gotoAppShell } from "./app";
import { openAgentRoute, seedMockAgentWorkspace, type MockAgentWorkspace } from "./mock-agent";
import { connectNewWorkspaceDaemonClient } from "./new-workspace";
import { approveClientPluginsInUi } from "./plugin-execution-approval";
import { pluginRequirements } from "./plugin-fixture";
import { getServerId } from "./server-id";
import { waitForSidebarHydration } from "./workspace-ui";

const ALPHA_PLUGIN_ID = "chat-footer-alpha";
const BETA_PLUGIN_ID = "chat-footer-beta";
const EMPTY_PLUGIN_ID = "chat-footer-empty";

const ALPHA_SOURCE = `import React from "react";
import { Text, View } from "react-native";
import { useAgent } from "@getpaseo/plugin/client";
import { AgentChat } from "@getpaseo/plugin/client/ui";

function AlphaFooter({ agentId, theme }) {
  const title = useAgent(agentId, (entry) => entry.title);
  if (title === "Agent footer hidden") return null;
  if (title === "Agent footer crash") {
    throw new Error("Alpha footer exploded");
  }
  if (title === "Agent footer nested") {
    return (
      <View style={{ height: 180 }}>
        <AgentChat agentId={agentId} composer={false} testID="nested-footer-chat" />
      </View>
    );
  }
  const height = title === "Agent footer tall" ? 240 : title === "Agent footer compact" ? 36 : 72;
  const label =
    title === "Agent footer tall"
      ? "Alpha tall"
      : title === "Agent footer compact"
        ? "Alpha compact"
        : "Alpha initial";
  return (
    <View style={{ height, justifyContent: "center", backgroundColor: theme.colors.surface1 }}>
      <Text style={{ color: theme.colors.foreground }}>{label}</Text>
    </View>
  );
}

export default function contribute(client) {
  return client.addChatFooterItem({ id: "alpha", Component: AlphaFooter });
}`;

const BETA_SOURCE = `import React from "react";
import { Pressable, Text, View } from "react-native";
import { AgentChat } from "@getpaseo/plugin/client/ui";

function SummaryScreen({ theme, params }) {
  return (
    <View style={{ flex: 1, padding: 16, gap: 12, backgroundColor: theme.colors.surface0 }}>
      <Text style={{ color: theme.colors.foreground }}>{"Summary for " + params.agentId}</Text>
      <View style={{ flex: 1, minHeight: 0 }}>
        <AgentChat agentId={params.agentId} composer={false} testID="summary-agent-chat" />
      </View>
    </View>
  );
}

function BetaFooter({ agentId, theme, openScreen }) {
  return (
    <View
      style={{
        paddingVertical: 10,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
      }}
    >
      <Text style={{ color: theme.colors.foreground }}>Beta footer</Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Open footer summary"
        onPress={() => openScreen({ screenId: "summary", params: { agentId } })}
      >
        <Text style={{ color: theme.colors.foreground }}>Open summary</Text>
      </Pressable>
    </View>
  );
}

export default function contribute(client) {
  client.addScreen({ id: "summary", title: "Footer summary", Component: SummaryScreen });
  return client.addChatFooterItem({ id: "beta", Component: BetaFooter });
}`;

const EMPTY_NULL_SOURCE = `import { useEffect } from "react";

export default function contribute(client) {
  return client.addChatFooterItem({
    id: "hidden",
    Component() {
      useEffect(() => console.info("Empty chat footer mounted"), []);
      return null;
    },
  });
}`;

async function withInstalledPlugins(
  plugins: ReadonlyArray<{ id: string; source: string }>,
  run: () => Promise<void>,
): Promise<void> {
  const directories: string[] = [];
  const client = await connectNewWorkspaceDaemonClient({ ownProjects: false });
  const previous = await client.getDaemonConfig();
  try {
    await client.patchDaemonConfig({ pluginsEnabled: true });
    for (const plugin of plugins) {
      const directory = await mkdtemp(path.join(tmpdir(), `paseo-${plugin.id}-`));
      directories.push(directory);
      await writeFile(
        path.join(directory, "paseo-plugin.json"),
        JSON.stringify({ id: plugin.id, requirements: pluginRequirements }),
      );
      await writeFile(path.join(directory, "index.client.tsx"), plugin.source);
      await client.installDirectoryPlugin(directory);
    }
    await run();
  } finally {
    for (const plugin of [...plugins].toReversed()) {
      await client.removePlugin(plugin.id).catch(() => undefined);
    }
    await client
      .patchDaemonConfig({ pluginsEnabled: previous.config.pluginsEnabled ?? false })
      .catch(() => undefined);
    await client.close().catch(() => undefined);
    await Promise.all(directories.map((dir) => rm(dir, { recursive: true, force: true })));
  }
}

export async function verifyNullChatFooterKeepsEmptyMessage(page: Page): Promise<void> {
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "chat-footer-empty-",
    title: "Empty archived chat",
  });
  try {
    await agent.client.archiveAgent(agent.agentId);
    await gotoAppShell(page);
    await waitForSidebarHydration(page);
    await openSessions(page);
    await page.getByTestId(`agent-row-${getServerId()}-${agent.agentId}`).click();
    await expect(page.getByRole("button", { name: "Unarchive", exact: true })).toBeVisible();
    const emptyMessage = page.getByText("Start chatting with this agent...", { exact: true });
    await expect(emptyMessage).toBeVisible();

    const footerMounted = page.waitForEvent("console", {
      predicate: (message) => message.text() === "Empty chat footer mounted",
    });
    await withInstalledPlugins([{ id: EMPTY_PLUGIN_ID, source: EMPTY_NULL_SOURCE }], async () => {
      await approveClientPluginsInUi(page, [EMPTY_PLUGIN_ID]);
      await footerMounted;
      await expect(emptyMessage).toBeVisible();
    });
  } finally {
    await agent.cleanup();
  }
}

async function seedOverflowingConversation(): Promise<MockAgentWorkspace> {
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "chat-footer-journey-",
    title: "Agent footer initial",
  });
  for (let turn = 1; turn <= 10; turn += 1) {
    await agent.client.sendAgentMessage(
      agent.agentId,
      `Turn ${turn}: confirm scrolling chat footer anchoring`,
    );
    await agent.client.waitForFinish(agent.agentId, 30_000);
  }
  return agent;
}

async function readScrollMetrics(page: Page) {
  return page
    .locator('[data-testid="agent-chat-scroll"]:visible')
    .first()
    .evaluate((el) => ({
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      distanceFromBottom: el.scrollHeight - el.clientHeight - el.scrollTop,
    }));
}

async function expectPinnedToBottom(page: Page): Promise<void> {
  await expect
    .poll(async () => (await readScrollMetrics(page)).distanceFromBottom, { timeout: 10_000 })
    .toBeLessThanOrEqual(4);
}

async function scrollUpWithWheel(page: Page): Promise<void> {
  const scroller = page.locator('[data-testid="agent-chat-scroll"]:visible').first();
  await scroller.hover();
  for (let step = 0; step < 8; step += 1) {
    await page.mouse.wheel(0, -320);
  }
  await expect
    .poll(async () => (await readScrollMetrics(page)).distanceFromBottom, { timeout: 10_000 })
    .toBeGreaterThan(120);
}

export async function verifyChatFooterItemsJourney(page: Page): Promise<void> {
  const agent = await seedOverflowingConversation();
  try {
    await withInstalledPlugins(
      [
        { id: ALPHA_PLUGIN_ID, source: ALPHA_SOURCE },
        { id: BETA_PLUGIN_ID, source: BETA_SOURCE },
      ],
      async () => {
        await openAgentRoute(page, agent);
        await approveClientPluginsInUi(page, [ALPHA_PLUGIN_ID, BETA_PLUGIN_ID]);

        const scroller = page.locator('[data-testid="agent-chat-scroll"]:visible').first();
        const footerContainer = scroller.getByTestId("plugin-chat-footer-items");

        await expect(footerContainer.getByText("Alpha initial", { exact: true })).toBeVisible();
        await expect(footerContainer.getByText("Beta footer", { exact: true })).toBeVisible();

        const layoutFacts = await scroller.evaluate((root) => {
          const footer = root.querySelector('[data-testid="plugin-chat-footer-items"]');
          const turnFooters = root.querySelectorAll('[data-testid="turn-footer"]');
          const lastTurnFooter = turnFooters[turnFooters.length - 1] ?? null;
          if (!footer || !lastTurnFooter) {
            return { hasBoth: false, precedesTurnFooter: false, paddingLeft: "", paddingRight: "" };
          }
          const style = getComputedStyle(footer);
          return {
            hasBoth: true,
            precedesTurnFooter: Boolean(
              footer.compareDocumentPosition(lastTurnFooter) & Node.DOCUMENT_POSITION_FOLLOWING,
            ),
            paddingLeft: style.paddingLeft,
            paddingRight: style.paddingRight,
          };
        });
        expect(layoutFacts).toEqual({
          hasBoth: true,
          precedesTurnFooter: true,
          paddingLeft: "0px",
          paddingRight: "0px",
        });

        await expectPinnedToBottom(page);

        await agent.client.updateAgent(agent.agentId, { name: "Agent footer tall" });
        await expect(footerContainer.getByText("Alpha tall", { exact: true })).toBeVisible();
        await expectPinnedToBottom(page);

        await agent.client.updateAgent(agent.agentId, { name: "Agent footer compact" });
        await expect(footerContainer.getByText("Alpha compact", { exact: true })).toBeVisible();
        await expectPinnedToBottom(page);

        await scrollUpWithWheel(page);
        await expect(
          footerContainer.getByText("Alpha compact", { exact: true }),
        ).not.toBeInViewport();
        const detachedBeforeGrowth = await readScrollMetrics(page);

        await agent.client.updateAgent(agent.agentId, { name: "Agent footer tall" });
        await expect(footerContainer.getByText("Alpha tall", { exact: true })).toBeAttached();
        const detachedAfterGrowth = await readScrollMetrics(page);
        expect(
          Math.abs(detachedAfterGrowth.scrollTop - detachedBeforeGrowth.scrollTop),
        ).toBeLessThanOrEqual(4);
        expect(detachedAfterGrowth.distanceFromBottom).toBeGreaterThan(120);

        await page.getByRole("button", { name: "Scroll to bottom" }).click();
        await expect(footerContainer.getByText("Alpha tall", { exact: true })).toBeInViewport();
        await expectPinnedToBottom(page);

        await agent.client.updateAgent(agent.agentId, { name: "Agent footer hidden" });
        await expect(footerContainer.getByText("Alpha tall", { exact: true })).toHaveCount(0);
        await expect(footerContainer.getByText("Beta footer", { exact: true })).toBeVisible();
        await expectPinnedToBottom(page);

        await agent.client.updateAgent(agent.agentId, { name: "Agent footer nested" });
        const nestedChat = footerContainer.getByTestId("nested-footer-chat");
        await expect(nestedChat).toBeVisible();
        await expect(nestedChat.getByTestId("plugin-chat-footer-items")).toHaveCount(0);

        await agent.client.updateAgent(agent.agentId, { name: "Agent footer crash" });
        await expect(
          footerContainer.getByText(/Plugin failed: Alpha footer exploded/),
        ).toBeVisible();
        await expect(footerContainer.getByText("Beta footer", { exact: true })).toBeVisible();

        await agent.client.updateAgent(agent.agentId, { name: "Agent footer compact" });
        await footerContainer.getByRole("button", { name: "Open footer summary" }).click();
        await expect(page.getByText(`Summary for ${agent.agentId}`, { exact: true })).toBeVisible();
        const embeddedChat = page.getByTestId("summary-agent-chat");
        await expect(embeddedChat.getByText("Beta footer", { exact: true })).toBeVisible();
      },
    );
  } finally {
    await agent.cleanup();
  }
}
