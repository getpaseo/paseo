import { describe, expect, it } from "vitest";
import { resolveToolbarStyle } from "./toolbar-chrome";

describe("resolveToolbarStyle", () => {
  it("enables pill chrome strictly on touch-primary devices and preserves bare icons on pointer-primary devices", () => {
    expect(resolveToolbarStyle(true)).toBe("pill");
    expect(resolveToolbarStyle(false)).toBe("bare-icon");
  });
});
