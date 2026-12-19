import { describe, expect, test } from "vitest";
import { turnTo } from "./geometry";

describe("turnTo", () => {
  test("takes the shorter way round", () => {
    expect(turnTo(10, 350)).toBe(-20);
    expect(turnTo(350, 10)).toBe(20);
  });

  test("takes the shorter way from a heading that has wound past a full turn", () => {
    expect(turnTo(610, 60)).toBe(170);
    expect(turnTo(-610, 60)).toBe(-50);
    expect(turnTo(7210, 0)).toBe(-10);
  });
});
