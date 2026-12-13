import { expect } from "@playwright/test";
import { test } from "../support/fixtures";
import {
  expectCompletedDiagram,
  requestDiagram,
  waitForDiagramTurnToComplete,
} from "../support/helpers/diagram";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";

const MERMAID_DIAGRAM = [
  "```mermaid",
  "flowchart LR",
  "  Start --> Middle",
  "  Middle --> Ship",
  "```",
].join("\n");

test("keeps the diagram source when the Mermaid runtime fails to load, then renders after it recovers", async ({
  page,
}) => {
  test.setTimeout(120_000);
  let runtimeChunkReachable = false;
  let blockedRequests = 0;
  await page.route(/html\.gen|\/_expo\/static\/js\/web\/html-[a-f0-9]+\.js/, async (route) => {
    if (runtimeChunkReachable) {
      await route.continue();
      return;
    }
    blockedRequests += 1;
    await route.abort("connectionrefused");
  });

  const agent = await seedMockAgentWorkspace({
    repoPrefix: "mermaid-runtime-load-",
    title: "Mermaid runtime load",
    featureValues: {
      mockStreamingAssistantResponse: MERMAID_DIAGRAM,
      mockStreamingAssistantIntervalMs: 10,
    },
  });
  try {
    await test.step("A failed runtime load leaves the diagram source on screen", async () => {
      await openAgentRoute(page, agent);
      await requestDiagram(agent);
      await waitForDiagramTurnToComplete(agent);
      await expect(page.getByText("Middle --> Ship")).toBeVisible({ timeout: 30_000 });
      expect(blockedRequests).toBeGreaterThan(0);
      await expect(page.getByRole("img", { name: "Diagram" }).locator("iframe")).toHaveCount(0);
    });

    await test.step("Once the chunk is reachable, the next diagram loads it and renders", async () => {
      runtimeChunkReachable = true;
      await requestDiagram(agent);
      await waitForDiagramTurnToComplete(agent);
      await expectCompletedDiagram(page, ["Start", "Ship"]);
    });
  } finally {
    await agent.cleanup();
  }
});
