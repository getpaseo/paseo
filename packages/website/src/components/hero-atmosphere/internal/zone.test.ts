import { describe, expect, test } from "vitest";
import { BUTTERFLY_RANGE } from "./scene";
import { type HeroContent, sideZones } from "./zone";

describe("each side's zone", () => {
  test("ends above a mockup that runs under it", () => {
    const content: HeroContent = {
      width: 1440,
      headline: { left: 420, right: 1020 },
      mockup: { left: 120, right: 1320, top: 560 },
    };
    expect(sideZones(content)).toEqual({
      left: { x0: 16, x1: 300, y0: BUTTERFLY_RANGE.top, y1: 532 },
      right: { x0: 1140, x1: 1424, y0: BUTTERFLY_RANGE.top, y1: 532 },
    });
  });

  test("keeps its full depth beside a mockup that stops short of it", () => {
    const content: HeroContent = {
      width: 1920,
      headline: { left: 660, right: 1260 },
      mockup: { left: 400, right: 1520, top: 480 },
    };
    expect(sideZones(content)).toEqual({
      left: { x0: 16, x1: 300, y0: BUTTERFLY_RANGE.top, y1: BUTTERFLY_RANGE.bottom },
      right: { x0: 1620, x1: 1904, y0: BUTTERFLY_RANGE.top, y1: BUTTERFLY_RANGE.bottom },
    });
  });

  test("leaves a side without room to fly empty", () => {
    const content: HeroContent = {
      width: 1100,
      headline: { left: 120, right: 980 },
      mockup: null,
    };
    expect(sideZones(content)).toEqual({ left: null, right: null });
  });
});
