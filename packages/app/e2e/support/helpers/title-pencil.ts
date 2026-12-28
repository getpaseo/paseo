import { expect, type Locator } from "@playwright/test";

/** The smallest side a finger can hit, the iOS HIG's 44pt. */
const TOUCH_TARGET = 44;
/** How much page shows between the name and the pencil's pressed highlight, at the least. */
const CLEARANCE = 2;

/**
 * The pixels around the pencil that a press actually reaches, probed outward from its glyph. A
 * neighbour painted over the button ends the reach where it starts.
 */
async function readTapArea(pencil: Locator) {
  return pencil.evaluate((button) => {
    const glyph = button.querySelector("svg")!.getBoundingClientRect();
    const x = glyph.x + glyph.width / 2;
    const y = glyph.y + glyph.height / 2;
    const reaches = (px: number, py: number) => button.contains(document.elementFromPoint(px, py));
    const reach = (dx: number, dy: number) => {
      let steps = 0;
      while (steps < 100 && reaches(x + dx * (steps + 1), y + dy * (steps + 1))) steps += 1;
      return steps;
    };
    const left = x - reach(-1, 0);
    const right = x + reach(1, 0);
    const top = y - reach(0, -1);
    const bottom = y + reach(0, 1);
    return {
      left,
      width: right - left + 1,
      height: bottom - top + 1,
      cornersReached: [
        reaches(left + 0.5, top + 0.5),
        reaches(right - 0.5, top + 0.5),
        reaches(left + 0.5, bottom - 0.5),
        reaches(right - 0.5, bottom - 0.5),
      ],
    };
  });
}

/**
 * By touch, the pencil beside a title is a full target that no neighbour takes part of, and neither
 * the target nor its pressed highlight reaches the name.
 */
export async function expectPencilTouchTarget(pencil: Locator, title: Locator): Promise<void> {
  await expect(pencil).toBeVisible();
  await expect(async () => {
    const name = (await title.boundingBox())!;
    const highlight = (await pencil.boundingBox())!;
    const area = await readTapArea(pencil);
    const nameEnd = name.x + name.width;
    expect(highlight.x - nameEnd, "highlight clear of the name").toBeGreaterThanOrEqual(CLEARANCE);
    expect(area.left - nameEnd, "tap area off the name").toBeGreaterThanOrEqual(-0.5);
    expect(area.width, "tap area width").toBeGreaterThanOrEqual(TOUCH_TARGET);
    expect(area.height, "tap area height").toBeGreaterThanOrEqual(TOUCH_TARGET);
    expect(area.cornersReached, "tap area corners").toEqual([true, true, true, true]);
  }).toPass({ timeout: 10_000 });
}

/** Presses the top of a line of text under the title, straight below the pencil's glyph. */
export async function pressTextBelowPencil(pencil: Locator, text: Locator): Promise<void> {
  const glyph = (await pencil.locator("svg").boundingBox())!;
  const line = (await text.boundingBox())!;
  const x = glyph.x + glyph.width / 2;
  expect(line.x + line.width, "the text runs under the pencil").toBeGreaterThan(x);
  await pencil.page().touchscreen.tap(x, line.y + 1);
}
