import { test } from "../support/fixtures";
import { expectComposerToolbarFocusRings } from "../support/helpers/focus-ring";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";

test("keyboard focus stays visible on all four sides of composer toolbar controls", async ({
  page,
}) => {
  const session = await seedMockAgentWorkspace({
    repoPrefix: "focus-ring-toolbar-",
    title: "Focus ring toolbar",
  });
  try {
    await openAgentRoute(page, session);
    await expectComposerToolbarFocusRings(page);
  } finally {
    await session.cleanup();
  }
});
