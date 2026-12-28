import { describe, expect, it } from "vitest";
import { resolveRevealsWithoutHover, resolveShowsRowControlsWithoutHover } from "./hover-reveal";
import {
  createNativePointerCapabilitiesSource,
  createPointerCapabilitiesSource,
  type PointerCapabilities,
} from "./pointer-capabilities";
import { usePointerCapabilities as gpuiPointerCapabilities } from "./pointer-capabilities.gpui";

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
// A laptop with a touch screen: a mouse hovers, a finger cannot.
const touchLaptop = browserPointer({
  "(hover: hover) and (pointer: fine)": true,
  "(any-pointer: coarse)": true,
  "(pointer: coarse)": false,
});
const gpuiDesktop = gpuiPointerCapabilities();
const nativeTouch = createNativePointerCapabilitiesSource().getSnapshot();

describe("hover-revealed controls per target", () => {
  it("hides them until hover on GPUI and desktop web", () => {
    expect(resolveRevealsWithoutHover(gpuiDesktop, false)).toBe(false);
    expect(resolveRevealsWithoutHover(desktopBrowser, false)).toBe(false);
  });

  it("pins them on a touch screen, native or in a wide browser", () => {
    expect(resolveRevealsWithoutHover(nativeTouch, false)).toBe(true);
    expect(resolveRevealsWithoutHover(touchBrowser, false)).toBe(true);
  });

  it("pins them in the compact layout whatever the pointer", () => {
    expect(resolveRevealsWithoutHover(gpuiDesktop, true)).toBe(true);
    expect(resolveRevealsWithoutHover(desktopBrowser, true)).toBe(true);
  });

  it("pins a row's controls wherever a finger can reach the row", () => {
    expect(resolveShowsRowControlsWithoutHover(touchLaptop, false)).toBe(true);
    expect(resolveShowsRowControlsWithoutHover(desktopBrowser, false)).toBe(false);
    expect(resolveShowsRowControlsWithoutHover(desktopBrowser, true)).toBe(true);
  });
});
