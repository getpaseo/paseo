import { expect, type Page } from "@playwright/test";

export async function panZoomedImage(page: Page, viewportTestId: string): Promise<void> {
  const canvas = page.getByTestId(`${viewportTestId}-canvas`);
  const transformedContent = canvas.locator(":scope > div").first();
  const canvasBox = await canvas.boundingBox();
  expect(canvasBox, "the zoomable canvas should have measurable layout").not.toBeNull();
  const before = await transformedContent.boundingBox();
  expect(before, "the zoomed image should have measurable layout before dragging").not.toBeNull();
  expect(
    before!.width,
    "the zoomed image should overflow the viewport before panning",
  ).toBeGreaterThan(canvasBox!.width + 200);

  const startX = canvasBox!.x + canvasBox!.width / 2;
  const startY = canvasBox!.y + canvasBox!.height / 2;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX - 120, startY - 40, { steps: 10 });
  await page.mouse.up();

  await expect
    .poll(async () => {
      const after = await transformedContent.boundingBox();
      return after ? Math.abs(after.x - before!.x) : 0;
    })
    .toBeGreaterThan(80);
}
