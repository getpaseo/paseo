import { expect, test } from "../support/fixtures";
import { openAgentChat, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { approveClientPluginsInUi } from "../support/helpers/plugin-execution-approval";
import { copyPluginExample, withInstalledPreparedPlugins } from "../support/helpers/plugin-fixture";

const PLUGIN_ID = "user-message-actions";
const PROMPT = "Run the smoke tests on staging.";

test("a plugin button under a sent message puts its text in the message box", async ({ page }) => {
  test.setTimeout(120_000);
  const example = await copyPluginExample(PLUGIN_ID);
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "plugin-user-message-actions-",
    title: "Plugin message actions",
    initialPrompt: PROMPT,
    featureValues: { mockAssistantResponse: "All smoke tests pass." },
  });
  try {
    await withInstalledPreparedPlugins(
      [{ id: PLUGIN_ID, directory: example.directory }],
      async () => {
        await agent.client.waitForFinish(agent.agentId, 30_000);
        await openAgentChat(page, agent);
        await approveClientPluginsInUi(page, [PLUGIN_ID]);
        const message = page.getByTestId("user-message").filter({ hasText: PROMPT });
        const button = message.getByRole("button", { name: "Use this text again" });
        const composer = page.getByRole("textbox", { name: "Message agent..." });

        // With a pointer the button comes with the row, and the message keeps its height.
        await expect(message).toBeVisible();
        await expect(button).toHaveCount(0);
        const height = (await message.boundingBox())?.height;
        await message.getByText(PROMPT).hover();
        await expect(button).toBeVisible();
        expect((await message.boundingBox())?.height).toBe(height);

        await button.click();
        await expect(composer).toHaveText(PROMPT);
        await expect(composer).toBeFocused();

        // On a phone-sized screen the row always shows.
        await composer.fill("");
        await page.setViewportSize({ width: 390, height: 844 });
        await page.mouse.move(0, 0);
        await expect(button).toBeVisible();
        await button.click();
        await expect(composer).toHaveText(PROMPT);
      },
    );
  } finally {
    await agent.cleanup();
    await example.cleanup();
  }
});
