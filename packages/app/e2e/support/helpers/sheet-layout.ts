import { expect, type Locator } from "@playwright/test";

const SHEET_SETTLE_POLL_INTERVALS = [100, 100, 150, 200, 250] as const;

/** Fresh copy per poll: Playwright's `pollAgainstDeadline` mutates `intervals` via `pop()`/`shift()`. */
export function sheetSettlePollIntervals(): number[] {
  return [...SHEET_SETTLE_POLL_INTERVALS];
}

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

async function readBox(locator: Locator): Promise<Box> {
  const box = await locator.boundingBox();
  expect(box, "Expected the element to be laid out").not.toBeNull();
  return box as Box;
}

/** Vertical space between the bottom of one element and the top of the next. */
export async function readVerticalGap(upper: Locator, lower: Locator): Promise<number> {
  const [above, below] = await Promise.all([readBox(upper), readBox(lower)]);
  return Math.round(below.y - (above.y + above.height));
}

/**
 * A compact sheet slides up into place, so anything measured across two reads
 * has to wait for the surface to stop moving first.
 */
export async function waitForSettledPosition(locator: Locator): Promise<void> {
  let previousTop: number | null = null;
  await expect
    .poll(
      async () => {
        const { y } = await readBox(locator);
        const settled = previousTop === y;
        previousTop = y;
        return settled;
      },
      {
        message: "Expected the sheet to stop moving",
        intervals: sheetSettlePollIntervals(),
      },
    )
    .toBe(true);
}

/**
 * Taps a sheet row once the sheet has brought all of it on screen and stopped moving, as a finger
 * would. Clicking while any edge is still below the fold or mid-animation makes Playwright scroll
 * the overflow-hidden sheet host, shifting every sheet off its snap point.
 */
export async function tapSettledRow(row: Locator): Promise<void> {
  await expect(row).toBeInViewport({ ratio: 1 });
  await waitForSettledPosition(row);
  await row.click();
}
