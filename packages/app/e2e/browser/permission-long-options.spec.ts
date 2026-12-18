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
      const svg = button.locator("svg").first();
      const icon = await svg.boundingBox();
      const declaredWidth = Number(await svg.getAttribute("width"));
      if (!box || !icon) throw new Error("Permission action is not visible");
      return { right: box.x + box.width, iconWidth: icon.width, declaredWidth };
    }),
  );
  return { cardRight: cardBox.x + cardBox.width, edges };
}

async function longOptionLayout(page: Page) {
  const choice = page.getByRole("button", { name: LONG_OPTION });
  const label = choice.getByText(LONG_OPTION, { exact: false });
  await expect(label).toContainText("seconds are possible on macOS 14.");
  const button = await choice.boundingBox();
  if (!button) throw new Error("Long option is not visible");
  return label.evaluate((element, box) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const bounds = element.getBoundingClientRect();
    const fragments = Array.from(range.getClientRects());
    const lines = new Set(fragments.map((fragment) => Math.round(fragment.top)));
    return {
      fitsButtonBounds:
        bounds.left >= box.x &&
        bounds.right <= box.x + box.width &&
        bounds.top >= box.y &&
        bounds.bottom <= box.y + box.height,
      fitsLabelHeight: element.scrollHeight <= element.clientHeight,
      wrapsAcrossLines: lines.size > 1,
      fitsLabelBounds: fragments.every(
        (rect) =>
          rect.left >= bounds.left - 1 &&
          rect.right <= bounds.right + 1 &&
          rect.top >= bounds.top - 1 &&
          rect.bottom <= bounds.bottom + 1,
      ),
    };
  }, button);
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
      expect(edge.iconWidth).toBe(edge.declaredWidth);
    }
    expect(await longOptionLayout(page)).toEqual({
      fitsButtonBounds: true,
      fitsLabelHeight: true,
      wrapsAcrossLines: true,
      fitsLabelBounds: true,
    });

    await choosePermissionAction(page, LONG_OPTION);
    await expect(page.getByTestId("permission-request-question")).toHaveCount(0, {
      timeout: 30_000,
    });
  } finally {
    await session.cleanup();
  }
});
