import { expect, test } from "../support/fixtures";
import { openCommandCenter } from "../support/helpers/command-center";
import { getServerId } from "../support/helpers/server-id";
import { seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { openAgentRoute } from "../support/helpers/mock-agent";
import { resetSeededPageState } from "../support/helpers/archive-tab";
import { gotoAppShell } from "../support/helpers/app";

test("relative time advances across command center, tab tooltip and sidebar for a fresh workspace", async ({
  page,
}) => {
  const session = await seedMockAgentWorkspace({
    repoPrefix: "agent-relative-time-",
    title: "Relative time agent",
  });
  try {
    await session.client.waitForAgentUpsert(session.agentId, (agent) => agent.status === "idle");
    await resetSeededPageState(page);
    await page.clock.install({ time: Date.now() });
    await gotoAppShell(page);

    const commandCenter = await openCommandCenter(page);
    await commandCenter.getByTestId("command-center-input").fill("Relative time agent");
    const workspaceResult = commandCenter.getByTestId(
      `command-center-workspace-${getServerId()}:${session.workspaceId}`,
    );
    await expect(workspaceResult.getByTestId("command-center-result-timestamp")).toContainText(
      "just now",
    );
    await page.keyboard.press("Escape");

    await page.clock.fastForward("03:00");

    await openAgentRoute(page, session);
    await page.getByTestId(`workspace-tab-agent_${session.agentId}`).first().hover();
    await expect(page.getByTestId(`workspace-tab-tooltip-agent_${session.agentId}`)).toContainText(
      "3m ago",
    );

    await expect(page.getByTestId("sidebar-workspace-timestamp").first()).toHaveText("3m");
  } finally {
    await session.cleanup();
  }
});
