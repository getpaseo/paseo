import { expect, test } from "../support/fixtures";
import {
  expectCompletedDiagram,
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

function measureGantt(node: Element) {
  const element = node as SVGSVGElement;
  const ticks = Array.from(element.querySelectorAll(".tick text"))
    .filter((tick) => getComputedStyle(tick).visibility !== "hidden")
    .map((tick) => {
      const rect = tick.getBoundingClientRect();
      return { text: tick.textContent, left: rect.left, right: rect.right };
    });
  return { width: element.viewBox.baseVal.width, ticks };
}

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
    const viewport = page.getByTestId("mermaid-viewport").last();
    const svg = viewport.locator("iframe").contentFrame().locator("#diagram svg");
    await expect(async () => {
      const box = await viewport.boundingBox();
      const svgBox = await svg.boundingBox();
      const geometry = await svg.evaluate(measureGantt);
      expect(box).not.toBeNull();
      expect(svgBox).not.toBeNull();
      expect(geometry.width, "gantt viewBox uses the diagram width").toBeGreaterThan(
        box!.width * 0.9,
      );
      expect(svgBox!.width, "rendered gantt uses the diagram width").toBeGreaterThan(
        box!.width * 0.9,
      );
      expect(geometry.width).toBeGreaterThan(240);
      expect(geometry.ticks.length).toBeGreaterThanOrEqual(3);
      for (let i = 1; i < geometry.ticks.length; i++) {
        expect(
          geometry.ticks[i].left,
          "adjacent date labels do not overlap",
        ).toBeGreaterThanOrEqual(geometry.ticks[i - 1].right);
      }
    }).toPass({ timeout: 15_000 });
  } finally {
    await agent.cleanup();
  }
});
