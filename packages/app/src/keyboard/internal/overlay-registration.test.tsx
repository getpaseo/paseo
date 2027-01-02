/**
 * @vitest-environment jsdom
 */
import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { overlays } from "./overlays";
import { createIosHardwareClaimBridge } from "./sources/ios-claims";

// Load the native (iOS/Android) implementation explicitly rather than the `.web.ts` variant.
const { useOverlayKeys } = await vi.importActual<typeof import("./overlay-registration")>(
  "./overlay-registration.ts",
);

describe("native useOverlayKeys", () => {
  it("republishes overlay keys to native hardware listeners when keys change while active", () => {
    const published: string[][] = [];
    const bridge = createIosHardwareClaimBridge({
      setOverlayKeys: (keys) => published.push([...keys]),
      setClaimedShortcuts() {},
    });
    const unsubscribe = overlays.subscribe(() => bridge.setOverlayKeys(overlays.getKeys()));

    const { rerender, unmount } = renderHook(
      ({ active, keys }: { active: boolean; keys: readonly string[] }) =>
        useOverlayKeys({
          active,
          layer: 10,
          manageFocus: false,
          keys,
          onKeyDown: () => false,
        }),
      {
        initialProps: {
          active: true,
          keys: ["ArrowUp", "ArrowDown", "Tab", "Enter", "Escape"] as readonly string[],
        },
      },
    );

    expect(published).toEqual([["ArrowUp", "ArrowDown", "Tab", "Enter", "Escape"]]);

    // Switching from leading `/` (with Escape) to `@` (without Escape) without closing must
    // publish the narrower key set to native hardware keyboard listeners.
    rerender({ active: true, keys: ["ArrowUp", "ArrowDown", "Tab", "Enter"] });
    expect(published).toEqual([
      ["ArrowUp", "ArrowDown", "Tab", "Enter", "Escape"],
      ["ArrowUp", "ArrowDown", "Tab", "Enter"],
    ]);

    // Identical keys in a fresh array must not publish a duplicate native update.
    rerender({ active: true, keys: ["ArrowUp", "ArrowDown", "Tab", "Enter"] });
    expect(published).toHaveLength(2);

    // Deactivating releases keys and reactivating publishes once cleanly.
    rerender({ active: false, keys: ["ArrowUp", "ArrowDown", "Tab", "Enter"] });
    expect(published).toEqual([
      ["ArrowUp", "ArrowDown", "Tab", "Enter", "Escape"],
      ["ArrowUp", "ArrowDown", "Tab", "Enter"],
      [],
    ]);

    rerender({ active: true, keys: ["ArrowUp", "ArrowDown", "Tab", "Enter"] });
    expect(published).toEqual([
      ["ArrowUp", "ArrowDown", "Tab", "Enter", "Escape"],
      ["ArrowUp", "ArrowDown", "Tab", "Enter"],
      [],
      ["ArrowUp", "ArrowDown", "Tab", "Enter"],
    ]);

    unmount();
    expect(published).toEqual([
      ["ArrowUp", "ArrowDown", "Tab", "Enter", "Escape"],
      ["ArrowUp", "ArrowDown", "Tab", "Enter"],
      [],
      ["ArrowUp", "ArrowDown", "Tab", "Enter"],
      [],
    ]);
    unsubscribe();
  });
});
