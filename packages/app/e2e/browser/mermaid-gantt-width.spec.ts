import { test } from "../support/fixtures";
import {
  expectCompletedDiagram,
  expectReadableGanttDates,
  requestDiagram,
  waitForDiagramTurnToComplete,
} from "../support/helpers/diagram";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";

const GANTT = [
  "```mermaid",
  "gantt",
  "  title Release plan",
  "  dateFormat YYYY-MM-DD",
  "  section Build",
  "  Design :a1, 2024-01-01, 10d",
  "  Implement :after a1, 20d",
  "```",
].join("\n");

test.use({ viewport: { width: 1280, height: 900 } });

test("renders gantt dates across the available diagram width", async ({ page }) => {
  test.setTimeout(120_000);
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "mermaid-gantt-",
    title: "Mermaid Gantt",
    featureValues: {
      mockStreamingAssistantResponse: GANTT,
      mockStreamingAssistantIntervalMs: 10,
    },
  });
  try {
    await openAgentRoute(page, agent);
    await requestDiagram(agent);
    await waitForDiagramTurnToComplete(agent);
    await expectCompletedDiagram(page, ["Design", "Implement"]);
    await expectReadableGanttDates(page);
  } finally {
    await agent.cleanup();
  }
});
