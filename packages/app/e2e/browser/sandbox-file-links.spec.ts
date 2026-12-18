import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "../support/fixtures";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";

test("a Codex sandbox:/ link in chat opens the file behind it", async ({ page }) => {
  const repoDir = await mkdtemp(path.join(os.tmpdir(), "paseo-sandbox-link-"));
  const guide = path.join(repoDir, "guide.md");
  await writeFile(guide, "# Sandbox link destination\n");
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "sandbox-file-links-",
    title: "Sandbox links",
    initialPrompt: "Show the links",
    featureValues: {
      mockAssistantResponse: `[Plain path](${guide})\n\n[Sandbox link](sandbox:${guide})`,
    },
  });
  try {
    await agent.client.waitForFinish(agent.agentId, 30_000);
    await openAgentRoute(page, agent);

    await page
      .getByTestId("assistant-message")
      .getByRole("link", { name: "Sandbox link", exact: true })
      .click();

    await expect(page.getByText("Sandbox link destination", { exact: true })).toBeVisible();
  } finally {
    await agent.cleanup();
    await rm(repoDir, { recursive: true, force: true });
  }
});
