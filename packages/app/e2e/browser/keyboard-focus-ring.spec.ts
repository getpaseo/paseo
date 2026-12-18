import { test } from "../support/fixtures";
import {
  expectComposerToolbarFocusRings,
  expectControlFocusRingVisible,
  expectFilledSendButtonFocusRing,
} from "../support/helpers/focus-ring";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { waitForWorkspaceTabsVisible } from "../support/helpers/workspace-tabs";

test("keyboard focus stays visible across clipped toolbars, tabs, and filled controls", async ({
  page,
}) => {
  const session = await seedMockAgentWorkspace({
    repoPrefix: "focus-ring-toolbar-",
    title: "Focus ring toolbar",
  });
  try {
    await openAgentRoute(page, session);
    await expectComposerToolbarFocusRings(page);
    await expectFilledSendButtonFocusRing(page);
    await waitForWorkspaceTabsVisible(page);
    const firstTab = page
      .locator('[data-testid^="workspace-tab-"][role="button"]')
      .filter({ visible: true })
      .first();
    await expectControlFocusRingVisible(page, firstTab);
  } finally {
    await session.cleanup();
  }
});
