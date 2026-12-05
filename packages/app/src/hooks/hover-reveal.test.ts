import { describe, expect, it } from "vitest";
import { resolveRevealsWithoutHover } from "./hover-reveal";
import { createPointerCapabilitiesSource, type PointerCapabilities } from "./pointer-capabilities";

function browserPointer(queries: Record<string, boolean>): PointerCapabilities {
  const matchMedia = (query: string) =>
    ({
      matches: queries[query],
      addEventListener() {},
      removeEventListener() {},
    }) as unknown as MediaQueryList;
  return createPointerCapabilitiesSource(matchMedia).getSnapshot();
}

const desktopBrowser = browserPointer({
  "(hover: hover) and (pointer: fine)": true,
  "(any-pointer: coarse)": false,
  "(pointer: coarse)": false,
});
// iPad Safari: a wide web layout that no mouse drives.
const touchBrowser = browserPointer({
  "(hover: hover) and (pointer: fine)": false,
  "(any-pointer: coarse)": true,
  "(pointer: coarse)": true,
});
const nativeTouch: PointerCapabilities = { finePointer: false, touchScreen: true };

describe("hover-revealed controls per target", () => {
  it("hides them until hover on a desktop browser", () => {
    expect(resolveRevealsWithoutHover(desktopBrowser, false)).toBe(false);
  });

  it("pins them on a touch screen, native or in a wide browser", () => {
    expect(resolveRevealsWithoutHover(nativeTouch, false)).toBe(true);
    expect(resolveRevealsWithoutHover(touchBrowser, false)).toBe(true);
  });

  it("pins them in the compact layout whatever the pointer", () => {
    expect(resolveRevealsWithoutHover(desktopBrowser, true)).toBe(true);
  });
});
