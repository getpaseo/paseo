import { describe, expect, it } from "vitest";
import { resolveTabRevealOffset } from "./tab-reveal";

describe("resolveTabRevealOffset", () => {
  it("leaves a fully visible tab where it is", () => {
    expect(
      resolveTabRevealOffset({ tabX: 40, tabWidth: 80, viewWidth: 300, offset: 0 }),
    ).toBeNull();
  });

  it("centers a tab clipped past the strip's end", () => {
    expect(resolveTabRevealOffset({ tabX: 500, tabWidth: 100, viewWidth: 300, offset: 0 })).toBe(
      400,
    );
  });

  it("centers a tab clipped before the strip's start", () => {
    expect(resolveTabRevealOffset({ tabX: 100, tabWidth: 100, viewWidth: 300, offset: 150 })).toBe(
      0,
    );
  });

  it("aligns a tab wider than the strip to its start", () => {
    expect(resolveTabRevealOffset({ tabX: 400, tabWidth: 350, viewWidth: 300, offset: 0 })).toBe(
      400,
    );
  });

  it("waits until the strip has a width", () => {
    expect(
      resolveTabRevealOffset({ tabX: 500, tabWidth: 100, viewWidth: 0, offset: 0 }),
    ).toBeNull();
  });
});
