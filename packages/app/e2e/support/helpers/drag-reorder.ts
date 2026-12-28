import type { Locator, Page } from "@playwright/test";

/** Drags a row's grip handle with the mouse until it sits above `target`. */
export async function dragGripAboveTarget(
  page: Page,
  row: Locator,
  grip: Locator,
  target: Locator,
  missingMessage: string,
): Promise<void> {
  await row.hover();
  const handle = await grip.boundingBox();
  const targetBox = await target.boundingBox();
  if (!handle || !targetBox) throw new Error(missingMessage);
  const x = handle.x + handle.width / 2;
  const startY = handle.y + handle.height / 2;
  await page.mouse.move(x, startY);
  await page.mouse.down();
  await page.mouse.move(x, startY - 10, { steps: 3 });
  await page.mouse.move(x, targetBox.y + 4, { steps: 12 });
  await page.mouse.up();
}
