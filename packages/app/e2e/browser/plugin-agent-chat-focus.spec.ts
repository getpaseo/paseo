import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test, type Page } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { openCommandCenter } from "../support/helpers/command-center";
import { expectComposerText } from "../support/helpers/composer";
import {
  openAgentRoute,
  seedMockAgentWorkspace,
  type MockAgentWorkspace,
} from "../support/helpers/mock-agent";
import { connectNewWorkspaceDaemonClient } from "../support/helpers/new-workspace";
import { approveClientPluginsInUi } from "../support/helpers/plugin-execution-approval";
import { pluginRequirements } from "../support/helpers/plugin-fixture";

const PLUGIN_ID = "agent-chat-focus-e2e";
const SCREEN_TITLE = "Embeds";
const PHONE = { width: 390, height: 844 };

type EmbedComposer =
  | false
  | {
      controls?: "all" | "none";
    };

/**
 * A screen with one `AgentChat` per agent under a header of its own, plus a client slash command
 * that a full composer runs and a `controls: "none"` composer sends as text. A button opens the
 * first agent's chat in a plugin modal too, and a workspace panel shows the same chats side by side.
 */
function pluginSource(input: { agentIds: string[]; composer: EmbedComposer }): string {
  return `import { useCallback } from "react";
import { Pressable, Text, View } from "react-native";
import { AgentChat, Modal, SidebarRow } from "@getpaseo/plugin/client/ui";
import { useState } from "react";

const AGENT_IDS = ${JSON.stringify(input.agentIds)};
const COMPOSER = ${JSON.stringify(input.composer)};

function Embeds() {
  const [modalOpen, setModalOpen] = useState(false);
  return (
    <View style={{ flex: 1 }}>
      <Text testID="plugin-header" style={{ padding: 8 }}>Embedded agents</Text>
      <Pressable accessibilityRole="button" onPress={() => setModalOpen(true)}>
        <Text>Open in modal</Text>
      </Pressable>
      <Modal title="Agent in a modal" open={modalOpen} onOpenChange={setModalOpen}>
        <Modal.Content scrollable={false}>
          <AgentChat agentId={AGENT_IDS[0]} composer={COMPOSER} testID="modal-embed" />
        </Modal.Content>
      </Modal>
      <View style={{ flex: 1, flexDirection: "row" }}>
        {AGENT_IDS.map((agentId) => (
          <View key={agentId} style={{ flex: 1, minWidth: 0 }}>
            <AgentChat agentId={agentId} composer={COMPOSER} renderPreviewHeader={({ model }) => <Text testID="custom-header">{model}</Text>} testID={"embed-" + agentId} />
          </View>
        ))}
      </View>
    </View>
  );
}

function Board() {
  return (
    <View style={{ flex: 1, flexDirection: "row" }}>
      {AGENT_IDS.map((agentId) => (
        <View key={agentId} style={{ flex: 1, minWidth: 0 }}>
          <AgentChat agentId={agentId} composer={COMPOSER} testID={"panel-embed-" + agentId} />
        </View>
      ))}
    </View>
  );
}

function EmbedsItem({ currentScreen, openScreen }) {
  const open = useCallback(() => openScreen({ screenId: "main" }), [openScreen]);
  return <SidebarRow icon="Bot" active={currentScreen?.screenId === "main"} onPress={open} />;
}

export default function contribute(plugin) {
  plugin.addScreen({ id: "main", title: "${SCREEN_TITLE}", Component: Embeds });
  plugin.addSidebarHeaderItem({ id: "main", title: "${SCREEN_TITLE}", Component: EmbedsItem });
  plugin.addWorkspacePanel({ id: "board", title: "Board", icon: "Bot", context: "workspace", Component: Board });
  plugin.addCommandCenterItem({
    id: "board",
    title: "Open embeds board",
    icon: "Bot",
    context: "workspace",
    onSelect({ openPanel }) {
      openPanel("board");
    },
  });
  plugin.addSlashCommand({
    name: "stamp",
    context: "agent",
    description: "Stamp the agent",
    argumentHint: "",
    onSubmit() {},
  });
  return () => {};
}`;
}

interface Scenario {
  agents: MockAgentWorkspace[];
  embed(agentId: string): ReturnType<Page["getByTestId"]>;
}

async function withEmbeds(
  page: Page,
  input: { agents: { title: string; model: string; prompt: string }[]; composer: EmbedComposer },
  run: (scenario: Scenario) => Promise<void>,
): Promise<void> {
  const agents: MockAgentWorkspace[] = [];
  const client = await connectNewWorkspaceDaemonClient({ ownProjects: false });
  const previous = await client.getDaemonConfig();
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-agent-chat-focus-"));
  try {
    for (const agent of input.agents) {
      agents.push(
        await seedMockAgentWorkspace({
          repoPrefix: "agent-chat-focus-",
          title: agent.title,
          model: agent.model,
          initialPrompt: agent.prompt,
        }),
      );
    }
    await writeFile(
      path.join(directory, "paseo-plugin.json"),
      JSON.stringify({ id: PLUGIN_ID, requirements: pluginRequirements }),
    );
    await writeFile(
      path.join(directory, "index.client.tsx"),
      pluginSource({ agentIds: agents.map((agent) => agent.agentId), composer: input.composer }),
    );
    await client.patchDaemonConfig({ pluginsEnabled: true });
    await client.installDirectoryPlugin(directory);
    await gotoAppShell(page);
    await approveClientPluginsInUi(page, [PLUGIN_ID]);
    await page.getByRole("button", { name: SCREEN_TITLE, exact: true }).click();
    const embed = (agentId: string) => page.getByTestId(`embed-${agentId}`);
    for (const agent of agents) {
      await expect(embed(agent.agentId).getByTestId("user-message").first()).toBeVisible({
        timeout: 30_000,
      });
    }
    await run({ agents, embed });
  } finally {
    await client.removePlugin(PLUGIN_ID).catch(() => undefined);
    await client
      .patchDaemonConfig({ pluginsEnabled: previous.config.pluginsEnabled ?? false })
      .catch(() => undefined);
    await client.close().catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
    for (const agent of agents) await agent.cleanup();
  }
}

async function agentStatus(agent: MockAgentWorkspace): Promise<string | null> {
  const fetched = await agent.client.fetchAgent({ agentId: agent.agentId });
  return fetched?.agent.status ?? null;
}

/** Clicks land on text, not on a field, so Escape routes as the interrupt shortcut. */
async function expectEscapeInterruptsOnlyTheFocusedEmbed(
  page: Page,
  input: { left: MockAgentWorkspace; right: MockAgentWorkspace; embed: Scenario["embed"] },
): Promise<void> {
  const { left, right, embed } = input;
  await test.step("Escape after a click outside the embeds interrupts neither", async () => {
    await page.getByTestId("plugin-header").click();
    await page.keyboard.press("Escape");
  });
  await test.step("Escape after a click in the left embed interrupts only it", async () => {
    await embed(left.agentId).getByTestId("user-message").first().click();
    await page.keyboard.press("Escape");
    await expect.poll(() => agentStatus(left), { timeout: 15_000 }).toBe("idle");
    // Interrupts go out in order, so a stray one from the first Escape has landed by now.
    expect(await agentStatus(right)).toBe("running");
  });
  await test.step("Escape after a click in the right embed interrupts it", async () => {
    await embed(right.agentId).getByTestId("user-message").first().click();
    await page.keyboard.press("Escape");
    await expect.poll(() => agentStatus(right), { timeout: 15_000 }).toBe("idle");
  });
}

test("a preview header replaces only the embedded facts line", async ({ page }) => {
  await withEmbeds(
    page,
    {
      agents: [{ title: "Preview", model: "e2e-fast-stream", prompt: "Say hello." }],
      composer: false,
    },
    async ({ agents: [agent], embed }) => {
      const chat = embed(agent.agentId);
      await expect(chat.getByTestId("custom-header")).not.toBeEmpty();
      await expect(chat.getByTestId("agent-pane-subtitle")).toHaveCount(0);
      await page.getByRole("button", { name: "Open in modal" }).click();
      await expect(
        page.getByTestId("modal-embed").getByTestId("agent-pane-subtitle"),
      ).toContainText(await chat.getByTestId("custom-header").innerText());
    },
  );
});

test('controls: "none" sends a plugin slash command to the agent as typed', async ({ page }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  await withEmbeds(
    page,
    {
      agents: [{ title: "Slash agent", model: "e2e-fast-stream", prompt: "Say hello." }],
      composer: { controls: "none" },
    },
    async ({ agents: [agent], embed }) => {
      await agent.client.waitForFinish(agent.agentId, 30_000);
      await expect(embed(agent.agentId).getByTestId("custom-header")).toHaveCount(0);
      const box = embed(agent.agentId).getByRole("textbox", { name: "Message agent..." });
      await box.fill("/stamp the invoices");
      await box.press("Enter");
      await expect(embed(agent.agentId).getByTestId("user-message").last()).toContainText(
        "/stamp the invoices",
      );
    },
  );
});

test("Escape interrupts only the embed that has focus", async ({ page }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await withEmbeds(
    page,
    {
      agents: [
        { title: "Left agent", model: "one-minute-stream", prompt: "Keep running left." },
        { title: "Right agent", model: "one-minute-stream", prompt: "Keep running right." },
      ],
      composer: { controls: "none" },
    },
    async ({ agents: [left, right], embed }) => {
      await expect.poll(() => agentStatus(left), { timeout: 15_000 }).toBe("running");
      await expect.poll(() => agentStatus(right), { timeout: 15_000 }).toBe("running");

      await expectEscapeInterruptsOnlyTheFocusedEmbed(page, { left, right, embed });
    },
  );
});

test("Cmd+L focuses an embed's composer before any click", async ({ page }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await withEmbeds(
    page,
    {
      agents: [{ title: "Focus agent", model: "e2e-fast-stream", prompt: "Say hello." }],
      composer: { controls: "all" },
    },
    async ({ agents: [agent], embed }) => {
      const input = embed(agent.agentId).getByRole("textbox");
      await expect(input).toBeVisible();
      await expect(input).not.toBeFocused();
      await page.keyboard.press("ControlOrMeta+l");
      await expect(input).toBeFocused();
    },
  );
});

test("a phone-width plugin modal shows an agent's chat", async ({ page }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  await withEmbeds(
    page,
    {
      agents: [{ title: "Modal agent", model: "e2e-fast-stream", prompt: "Say hello." }],
      composer: { controls: "none" },
    },
    async () => {
      // At phone width the modal is a bottom sheet whose body renders under the app's root
      // portal host, outside the plugin screen's React tree.
      await page.setViewportSize(PHONE);
      await page.getByRole("button", { name: "Open in modal", exact: true }).click();
      await expect(page.getByText("Agent in a modal", { exact: true })).toBeVisible();
      const modalEmbed = page.getByTestId("modal-embed");
      await expect(modalEmbed.getByTestId("user-message").first()).toContainText("Say hello.", {
        timeout: 30_000,
      });
      await expect(modalEmbed.getByRole("textbox", { name: "Message agent..." })).toBeVisible();
    },
  );
});

/** Picks the embed's current mode again from its picker, which draws at the overlay root. */
async function pickCurrentMode(page: Page, embed: ReturnType<Page["getByTestId"]>): Promise<void> {
  const trigger = embed.getByRole("button", { name: /^Select agent mode \(/ });
  const label = /^Select agent mode \((.+)\)$/.exec(
    (await trigger.getAttribute("aria-label")) ?? "",
  )?.[1];
  expect(label).toBeTruthy();
  await trigger.click();
  const popup = page.getByTestId("combobox-desktop-container").last();
  await expect(popup).toBeVisible({ timeout: 10_000 });
  await popup.getByRole("option", { name: label, exact: true }).click();
  await expect(page.getByTestId("combobox-desktop-container")).toHaveCount(0);
}

test("a full-composer embed applies a slash suggestion picked with the pointer", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  await withEmbeds(
    page,
    {
      agents: [{ title: "Suggestion agent", model: "e2e-fast-stream", prompt: "Say hello." }],
      composer: {},
    },
    async ({ agents: [agent], embed }) => {
      await agent.client.waitForFinish(agent.agentId, 30_000);
      const box = embed(agent.agentId).getByRole("textbox", { name: "Message agent..." });
      await box.click();
      await box.pressSequentially("/sta");
      // The list draws in the floating-panel portal, outside the embed's own nodes.
      const suggestion = page
        .getByTestId("composer-autocomplete-popover")
        .getByText("/stamp", { exact: true });
      await expect(suggestion).toBeVisible({ timeout: 30_000 });
      await suggestion.click();
      await expectComposerText(box, /^\/stamp\s*$/);
    },
  );
});

test("a portaled mode picker keeps its embed focused for Escape", async ({ page }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await withEmbeds(
    page,
    {
      agents: [
        { title: "Left agent", model: "one-minute-stream", prompt: "Keep running left." },
        { title: "Right agent", model: "one-minute-stream", prompt: "Keep running right." },
      ],
      composer: {},
    },
    async ({ agents: [left, right], embed }) => {
      await expect.poll(() => agentStatus(left), { timeout: 15_000 }).toBe("running");
      await expect.poll(() => agentStatus(right), { timeout: 15_000 }).toBe("running");

      await pickCurrentMode(page, embed(left.agentId));
      await page.keyboard.press("Escape");
      await expect.poll(() => agentStatus(left), { timeout: 15_000 }).toBe("idle");
      expect(await agentStatus(right)).toBe("running");
    },
  );
});

test("embeds in one workspace panel keep their own composers", async ({ page }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await withEmbeds(
    page,
    {
      agents: [
        { title: "Left agent", model: "e2e-fast-stream", prompt: "Say hello left." },
        { title: "Right agent", model: "e2e-fast-stream", prompt: "Say hello right." },
      ],
      composer: {},
    },
    async ({ agents: [left, right] }) => {
      await openAgentRoute(page, left);
      const commands = await openCommandCenter(page);
      await commands.getByTestId("command-center-input").fill("Open embeds board");
      await commands.getByRole("button", { name: "Open embeds board", exact: true }).click();
      const leftEmbed = page.getByTestId(`panel-embed-${left.agentId}`);
      const rightEmbed = page.getByTestId(`panel-embed-${right.agentId}`);
      await expect(leftEmbed.getByTestId("user-message").first()).toBeVisible({ timeout: 30_000 });
      await expect(rightEmbed.getByTestId("user-message").first()).toBeVisible({ timeout: 30_000 });

      // The fullscreen control shows on a phone once the draft runs past two lines.
      await page.setViewportSize(PHONE);
      await leftEmbed
        .getByRole("textbox", { name: "Message agent..." })
        .fill("First line\nSecond line\nThird line\nFourth line");
      await leftEmbed.getByRole("button", { name: "Fullscreen", exact: true }).click();
      await expect(leftEmbed.getByTestId("composer-fullscreen")).toBeVisible();
      await expect(rightEmbed.getByTestId("composer-fullscreen")).toHaveCount(0);
    },
  );
});
