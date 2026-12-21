import { expect } from "@playwright/test";
import { test } from "../support/fixtures";
import {
  expectCompletedDiagram,
  diagramLabelLines,
  requestDiagram,
  waitForDiagramTurnToComplete,
} from "../support/helpers/diagram";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";

// Context emulation alone does not reproduce Chromium's fractional layout rounding.
test.use({ launchOptions: { args: ["--force-device-scale-factor=1.75"] } });

test("wraps only the long flowchart label at 175% display scaling", async ({ page }) => {
  const long =
    "This is a very long node label that should wrap onto multiple lines instead of being clipped";
  const short = "short";
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "mermaid-wrap-",
    title: "Mermaid wrapping",
    featureValues: {
      mockStreamingAssistantResponse: [
        "```mermaid",
        "flowchart TD",
        ` A[${long}] --> B[${short}]`,
        "```",
      ].join("\n"),
      mockStreamingAssistantIntervalMs: 10,
    },
  });
  try {
    await openAgentRoute(page, agent);
    await requestDiagram(agent);
    await waitForDiagramTurnToComplete(agent);
    await expectCompletedDiagram(page, [long, short]);
    expect(await diagramLabelLines(page, long)).toBeGreaterThan(1);
    expect(await diagramLabelLines(page, short)).toBe(1);
  } finally {
    await agent.cleanup();
  }
});
