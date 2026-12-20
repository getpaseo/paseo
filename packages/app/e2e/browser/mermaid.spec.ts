import { expect, test } from "../support/fixtures";
import {
  closeDiagramFullscreen,
  closeDiagramFullscreenFromOutside,
  expectCompletedDiagram,
  expectDiagramRemainsRenderedWhileStreaming,
  expectDiagramWithLabels,
  expectFullscreenDiagram,
  expectFullscreenDiagramClosed,
  expectInlineDiagramFitsViewport,
  openDiagramFullscreen,
  reloadConversation,
  requestDiagram,
  toggleDiagramSourceAndVerifyControls,
  waitForDiagramTurnToComplete,
  zoomAndPanFullscreenDiagram,
} from "../support/helpers/diagram";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";

const SIMPLE_MERMAID = [
  "```mermaid",
  "flowchart LR",
  "  Start --> Middle",
  "  Middle --> Ship",
  "```",
].join("\n");

const TALL_MERMAID = [
  "```mermaid",
  "flowchart TD",
  ...Array.from({ length: 30 }, (_, i) => `N${i} --> N${i + 1}`),
  "```",
].join("\n");

const STREAMED_MERMAID = [
  "```mermaid",
  "flowchart LR",
  "  Start --> Middle",
  '  Middle --> Done["<i>Done</i>"]',
  "  Middle --> Review",
  "  Review --> Verify",
  "  Verify --> Ship",
  "  Ship --> Package",
  "  Package --> Sign",
  "  Sign --> Upload",
  "  Upload --> Publish",
  "  Publish --> Deploy",
  "  Deploy --> Observe",
  "  Observe --> Validate",
  "  Validate --> Announce",
  "  Announce --> Document",
  "  Document --> Archive",
  "  Archive --> Release",
  "```",
].join("\n");

test.describe("Mermaid diagrams", () => {
  test("bounds a tall inline diagram and supports source toggle, zoom, pan, and fullscreen dismissal", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "mermaid-fullscreen-",
      title: "Fullscreen Mermaid",
      featureValues: {
        mockStreamingAssistantResponse: TALL_MERMAID,
        mockStreamingAssistantIntervalMs: 10,
      },
    });
    try {
      await test.step("Open the conversation and wait for the bounded tall diagram", async () => {
        await openAgentRoute(page, agent);
        await requestDiagram(agent);
        await waitForDiagramTurnToComplete(agent);
        await expectCompletedDiagram(page, ["N0", "N30"]);
        await expectInlineDiagramFitsViewport(page);
      });

      await test.step("Source toggles preserve the diagram and exclude hidden controls", async () => {
        await toggleDiagramSourceAndVerifyControls(page);
      });

      await test.step("The toolbar opens the diagram fullscreen", async () => {
        await openDiagramFullscreen(page);
        await expectFullscreenDiagram(page, ["N0", "N30"]);
      });

      await test.step("The fullscreen diagram zooms with the wheel and pans by dragging", async () => {
        await zoomAndPanFullscreenDiagram(page);
      });

      await test.step("The close action returns to the conversation", async () => {
        await closeDiagramFullscreen(page);
        await expectFullscreenDiagramClosed(page);
        await expectCompletedDiagram(page, ["N0", "N30"]);
      });

      await test.step("Escape closes the fullscreen diagram", async () => {
        await openDiagramFullscreen(page);
        await expectFullscreenDiagram(page, ["N0", "N30"]);
        await page.keyboard.press("Escape");
        await expectFullscreenDiagramClosed(page);
      });

      await test.step("Clicking outside the diagram closes the fullscreen viewer", async () => {
        await openDiagramFullscreen(page);
        await expectFullscreenDiagram(page, ["N0", "N30"]);
        await closeDiagramFullscreenFromOutside(page);
        await expectFullscreenDiagramClosed(page);
      });
    } finally {
      await agent.cleanup();
    }
  });

  test("keeps a Mermaid diagram rendered while its message streams, completes, and reloads", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    let diagramTurnCompleted!: Promise<void>;

    const agent = await seedMockAgentWorkspace({
      repoPrefix: "mermaid-streaming-",
      title: "Streaming Mermaid",
      featureValues: {
        mockStreamingAssistantResponse: STREAMED_MERMAID,
        mockStreamingAssistantIntervalMs: 150,
      },
    });
    try {
      await test.step("Open the conversation and request a diagram", async () => {
        await openAgentRoute(page, agent);
        await requestDiagram(agent);
        diagramTurnCompleted = waitForDiagramTurnToComplete(agent);
      });

      await test.step("The diagram renders and stays rendered while tokens arrive", async () => {
        await expectDiagramWithLabels(page, ["Start", "Middle"]);
        await expectDiagramRemainsRenderedWhileStreaming(page, diagramTurnCompleted);
      });

      await test.step("The completed diagram shows the final streamed content", async () => {
        await diagramTurnCompleted;
        await expectCompletedDiagram(page, ["Start", "Done", "Release"]);
      });

      await test.step("The completed diagram remains rendered after reload", async () => {
        await reloadConversation(page);
        await expectCompletedDiagram(page, ["Start", "Done", "Release"]);
      });
    } finally {
      await agent.cleanup();
    }
  });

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
        mockStreamingAssistantResponse: SIMPLE_MERMAID,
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
});
