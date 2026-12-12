import { expect, test } from "../support/fixtures";
import { gateNextAgentMessage } from "../support/helpers/agent-message-gate";
import { expectVisibleAgentSurfacesIdle } from "../support/helpers/agent-stream";
import { selectModel } from "../support/helpers/app";
import { composerLocator, submitMessage } from "../support/helpers/composer";
import { seedWorkspace } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import {
  createAgentTabFromMenu,
  waitForWorkspaceTabsVisible,
} from "../support/helpers/workspace-tabs";
import { buildHostWorkspaceRoute } from "@/utils/host-routes";

// #12692: a message the daemon has not confirmed exists only in memory. If the app is killed
// while the send is in flight, the text is in neither the composer nor the timeline.
test("keeps a message whose send was in flight when the app reloaded", async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  const workspace = await seedWorkspace({
    repoPrefix: `message-in-flight-reload-${testInfo.workerIndex}-`,
  });
  try {
    const gate = await gateNextAgentMessage(page);
    await page.goto(buildHostWorkspaceRoute(getServerId(), workspace.workspaceId));
    await waitForWorkspaceTabsVisible(page);
    await createAgentTabFromMenu(page);
    await selectModel(page, "one-minute-stream");
    await submitMessage(page, "emit 1 coalesced agent stream updates for the first turn.");
    await expect(page.getByTestId("user-message")).toHaveCount(1);
    await expectVisibleAgentSurfacesIdle(page);

    const prompt = "Second message sent while the connection is dead.";
    await submitMessage(page, prompt);
    await gate.waitForRequest();

    await page.reload();

    const inComposer = composerLocator(page).filter({ hasText: prompt });
    const inTimeline = page.getByTestId("user-message").filter({ hasText: prompt });
    await expect(inComposer.or(inTimeline)).toHaveCount(1, { timeout: 15_000 });
  } finally {
    await workspace.cleanup();
  }
});
