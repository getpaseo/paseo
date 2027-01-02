/**
 * @vitest-environment jsdom
 */
import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { overlays } from "./overlays";

// Load the native (iOS/Android) implementation explicitly rather than the `.web.ts` variant.
const { useOverlayKeys } = await vi.importActual<typeof import("./overlay-registration")>(
  "./overlay-registration.ts",
);

describe("native useOverlayKeys", () => {
  it("notifies overlay subscribers when keys change while remaining active", () => {
    const observed: string[][] = [];
    const unsubscribe = overlays.subscribe(() => observed.push([...overlays.getKeys()]));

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

    expect(observed).toEqual([["ArrowUp", "ArrowDown", "Tab", "Enter", "Escape"]]);

    // Switching from leading `/` (with Escape) to `@` (without Escape) without closing must
    // publish the narrower key set to native hardware keyboard listeners.
    rerender({ active: true, keys: ["ArrowUp", "ArrowDown", "Tab", "Enter"] });
    expect(observed).toEqual([
      ["ArrowUp", "ArrowDown", "Tab", "Enter", "Escape"],
      ["ArrowUp", "ArrowDown", "Tab", "Enter"],
    ]);

    // Identical keys in a fresh array must not trigger a redundant notification.
    rerender({ active: true, keys: ["ArrowUp", "ArrowDown", "Tab", "Enter"] });
    expect(observed).toHaveLength(2);

    // Deactivating releases keys and reactivating publishes once without duplicating.
    rerender({ active: false, keys: ["ArrowUp", "ArrowDown", "Tab", "Enter"] });
    expect(observed).toEqual([
      ["ArrowUp", "ArrowDown", "Tab", "Enter", "Escape"],
      ["ArrowUp", "ArrowDown", "Tab", "Enter"],
      [],
    ]);

    rerender({ active: true, keys: ["ArrowUp", "ArrowDown", "Tab", "Enter"] });
    expect(observed).toEqual([
      ["ArrowUp", "ArrowDown", "Tab", "Enter", "Escape"],
      ["ArrowUp", "ArrowDown", "Tab", "Enter"],
      [],
      ["ArrowUp", "ArrowDown", "Tab", "Enter"],
    ]);

    unmount();
    expect(observed).toEqual([
      ["ArrowUp", "ArrowDown", "Tab", "Enter", "Escape"],
      ["ArrowUp", "ArrowDown", "Tab", "Enter"],
      [],
      ["ArrowUp", "ArrowDown", "Tab", "Enter"],
      [],
    ]);
    unsubscribe();
  });
});
