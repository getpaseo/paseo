import { describe, expect, it } from "vitest";
import { farEndOffsetLimit } from "./model";

// The phone emulator's command center: a 724pt list, a 251pt keyboard.
const VIEWPORT = 724;
const KEYBOARD = 251;

describe("farEndOffsetLimit", () => {
  it("lets a ten-row list scroll its first row clear of the keyboard's clip", () => {
    const rows = 600;
    const contentHeight = rows + KEYBOARD;
    expect(
      farEndOffsetLimit({
        contentHeight,
        reserved: KEYBOARD,
        viewportHeight: VIEWPORT,
        lift: KEYBOARD,
      }),
    ).toBe(rows + KEYBOARD - VIEWPORT);
  });

  it("gives back the reservation as the keyboard drops", () => {
    const contentHeight = 2000 + KEYBOARD;
    const atRest = { contentHeight, reserved: KEYBOARD, viewportHeight: VIEWPORT };
    expect(farEndOffsetLimit({ ...atRest, lift: KEYBOARD })).toBe(2000 + KEYBOARD - VIEWPORT);
    expect(farEndOffsetLimit({ ...atRest, lift: 100 })).toBe(2000 + 100 - VIEWPORT);
    expect(farEndOffsetLimit({ ...atRest, lift: 0 })).toBe(2000 - VIEWPORT);
  });

  it("is zero for a list shorter than what is on screen", () => {
    expect(
      farEndOffsetLimit({
        contentHeight: 300 + KEYBOARD,
        reserved: KEYBOARD,
        viewportHeight: VIEWPORT,
        lift: KEYBOARD,
      }),
    ).toBe(0);
  });
});
