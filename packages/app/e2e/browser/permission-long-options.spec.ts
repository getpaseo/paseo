import { expect, test, type Page } from "../support/fixtures";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { choosePermissionAction, waitForPermissionPrompt } from "../support/helpers/permissions";

const LONG_OPTION = "Use built-in relative date (recommended)";

/** Each action button's right edge and icon width, against the right edge of its card. */
async function actionEdges(page: Page) {
  const card = page.getByTestId("permission-request-question").first().locator("..");
  const cardBox = await card.boundingBox();
  if (!cardBox) throw new Error("Permission card is not visible");
  const buttons = await card.getByRole("button").all();
  const edges = await Promise.all(
    buttons.map(async (button) => {
      const box = await button.boundingBox();
      const icon = await button.locator("svg").first().boundingBox();
      if (!box || !icon) throw new Error("Permission action is not visible");
      return { right: box.x + box.width, height: box.height, iconWidth: icon.width };
    }),
  );
  return { cardRight: cardBox.x + cardBox.width, edges };
}

test("long permission options wrap inside the card on desktop", async ({ page }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1280, height: 900 });
  const session = await seedMockAgentWorkspace({
    repoPrefix: "permission-long-options-",
    title: "Long permission options",
    initialPrompt: "Emit a synthetic permission with long options.",
  });

  try {
    await openAgentRoute(page, session);
    await waitForPermissionPrompt(page, 120_000);

    const { cardRight, edges } = await actionEdges(page);
    expect(edges).toHaveLength(4);
    for (const edge of edges) {
      expect(edge.right).toBeLessThanOrEqual(cardRight);
      expect(edge.iconWidth).toBe(14);
    }
    // The longest option takes more than one line instead of running past the card.
    expect(edges[0]!.height).toBeGreaterThan(edges[3]!.height);

    await choosePermissionAction(page, LONG_OPTION);
    await expect(page.getByTestId("permission-request-question")).toHaveCount(0, {
      timeout: 30_000,
    });
  } finally {
    await session.cleanup();
  }
});
