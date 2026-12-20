import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { expect, test, type Page } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { expectComposerPlaceholder } from "../support/helpers/composer";
import { connectDaemonClient } from "../support/helpers/daemon-client-loader";
import { daemonWsRoutePattern } from "../support/helpers/daemon-port";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { approveClientPluginsInUi } from "../support/helpers/plugin-execution-approval";
import { copyPluginExample } from "../support/helpers/plugin-fixture";
import { parseWsJsonFrame } from "../support/helpers/ws-frames";

const PLUGIN_ID = "agent-chat-example";
const AGENT_TITLE = "Billing retries";
const FIRST_PROMPT = "Summarize the billing retry failures.";

function embed(page: Page) {
  return page.getByTestId("example-agent-chat");
}

// The workspace can warm the directory before the plugin opens. Keep it cold until
// the embedded picker is visible, then let the daemon publish its real catalog.
async function startWithLoadingProvider(page: Page, cwd: string) {
  let cold = true;
  await page.routeWebSocket(daemonWsRoutePattern(), (browser) => {
    const server = browser.connectToServer();
    server.onMessage((frame) => {
      if (!cold) return browser.send(frame);
      const envelope = parseWsJsonFrame<{ message?: SessionOutboundMessage }>(frame);
      const message = envelope?.message;
      if (message?.type === "providers_snapshot_update" && message.payload.cwd === cwd) return;
      if (message?.type === "get_providers_snapshot_response" && message.payload.cwd === cwd) {
        const { requestId, generatedAt } = message.payload;
        message.payload = {
          cwd,
          requestId,
          generatedAt,
          entries: [{ provider: "mock", status: "loading", enabled: true }],
        };
        browser.send(JSON.stringify(envelope));
        return;
      }
      browser.send(frame);
    });
  });
  return () => {
    cold = false;
  };
}

async function openAgentInEmbed(page: Page): Promise<void> {
  await gotoAppShell(page);
  await approveClientPluginsInUi(page, [PLUGIN_ID]);
  await page.getByRole("button", { name: "Agents", exact: true }).click();
  await page
    .getByTestId("example-agent-list")
    .getByRole("button", { name: AGENT_TITLE, exact: true })
    .click();
}

async function sendFromEmbed(page: Page, text: string): Promise<void> {
  const box = embed(page).getByRole("textbox", { name: "Message agent..." });
  await box.fill(text);
  await box.press("Enter");
}

test.describe("AgentChat", () => {
  test("a plugin screen embeds an agent's chat with the composer it chose", async ({
    page,
    context,
  }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width: 1280, height: 800 });
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "plugin-agent-chat-",
      title: AGENT_TITLE,
      initialPrompt: FIRST_PROMPT,
    });
    const client = await connectDaemonClient<DaemonClient>({ clientIdPrefix: "plugin-agent-chat" });
    const previous = await client.getDaemonConfig();
    const example = await copyPluginExample("agent-chat");
    try {
      await agent.client.waitForFinish(agent.agentId, 30_000);
      await client.patchDaemonConfig({ pluginsEnabled: true });
      await client.installDirectoryPlugin(example.directory);
      const allowSnapshots = await startWithLoadingProvider(page, agent.cwd);
      await openAgentInEmbed(page);

      await test.step("controls: none is a message box and Send", async () => {
        await expect(embed(page).getByTestId("user-message")).toContainText(FIRST_PROMPT);
        await expect(embed(page).getByTestId("assistant-message").first()).toBeVisible();
        await expectComposerPlaceholder(
          embed(page).getByRole("textbox", { name: "Message agent..." }),
          "Message this agent",
        );
        await expect(embed(page).getByTestId("agent-controls-toolbar")).toHaveCount(0);
        await expect(embed(page).getByTestId("message-input-attach-button")).toHaveCount(0);
        await expect(embed(page).getByTestId("context-window-meter")).toHaveCount(0);
        const choices = await page.getByTestId("example-composer-choices").boundingBox();
        const chat = await embed(page).boundingBox();
        expect(chat!.y).toBeGreaterThanOrEqual(choices!.y + choices!.height);
      });

      await test.step("a message sent from the embed streams into it", async () => {
        await sendFromEmbed(page, "Check the invoice PDFs next.");
        await expect(embed(page).getByTestId("user-message").last()).toContainText(
          "Check the invoice PDFs next.",
        );
        await agent.client.waitForFinish(agent.agentId, 30_000);
      });

      await test.step("slash text in the simple box reaches the agent as typed", async () => {
        await sendFromEmbed(page, "/exit");
        await expect(embed(page).getByTestId("user-message").last()).toContainText("/exit");
        await agent.client.waitForFinish(agent.agentId, 30_000);
        const fetched = await agent.client.fetchAgent({ agentId: agent.agentId });
        expect(fetched?.agent.archivedAt ?? null).toBeNull();
      });

      await test.step("the full composer is the agent tab's", async () => {
        await page.getByRole("button", { name: "Full", exact: true }).click();
        await expect(embed(page).getByTestId("agent-controls-toolbar")).toBeVisible();
        await expect(embed(page).getByTestId("message-input-attach-button")).toBeVisible();
        await expect(embed(page).getByTestId("context-window-meter")).toBeVisible();
        const selector = embed(page).getByTestId("combined-model-selector");
        await expect(selector).toContainText("Loading...");
        allowSnapshots();
        await client.refreshProvidersSnapshot({ cwd: agent.cwd, providers: ["mock"] });
        await expect(selector).toContainText("e2e-fast-stream");
      });

      await test.step("composer={false} shows the conversation without a composer", async () => {
        await page.getByRole("button", { name: "No composer", exact: true }).click();
        await expect(embed(page).getByTestId("user-message").first()).toContainText(FIRST_PROMPT);
        await expect(embed(page).getByRole("textbox", { name: "Message agent..." })).toHaveCount(0);
      });

      await test.step("the agent's tab and the embed stay live together", async () => {
        await page.getByRole("button", { name: "Simple", exact: true }).click();
        const tab = await context.newPage();
        await openAgentRoute(tab, { workspaceId: agent.workspaceId, agentId: agent.agentId });
        const tabBox = tab.getByRole("textbox", { name: "Message agent..." }).first();
        await tabBox.fill("Sent from the tab.");
        await tabBox.press("Enter");
        await expect(embed(page).getByTestId("user-message").last()).toContainText(
          "Sent from the tab.",
        );
        await sendFromEmbed(page, "Sent from the embed.");
        await expect(tab.getByTestId("user-message").last()).toContainText("Sent from the embed.");
        await tab.close();
      });
    } finally {
      await client.removePlugin(PLUGIN_ID).catch(() => undefined);
      await client
        .patchDaemonConfig({ pluginsEnabled: previous.config.pluginsEnabled ?? false })
        .catch(() => undefined);
      await client.close().catch(() => undefined);
      await example.cleanup();
      await agent.cleanup();
    }
  });
});
