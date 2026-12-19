import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// The native implementation, which iOS, Android and GPUI resolve. Metro's platform extensions pick
// it there, so it is imported by file here. Reanimated runs for real on its web implementation.
// @ts-expect-error TS5097: the explicit extension keeps the web file from shadowing it.
import { DialogFadeOverlay } from "./index.tsx";

beforeEach(() => vi.stubGlobal("React", React));

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

describe("DialogFadeOverlay on native", () => {
  // Reanimated's web timeline does not advance under the test runner, so the ramp itself is
  // checked live on a simulator. What a test can pin is the first frame: before this, the
  // dim mounted fully opaque and the backdrop landed in one frame.
  it("mounts transparent, so the backdrop and the card fade in together", () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    act(() =>
      root?.render(
        <DialogFadeOverlay
          closing={false}
          backdropColor="rgba(0,0,0,0.55)"
          style={undefined}
          layerStyle={undefined}
          testID="overlay"
        >
          <Text>Body</Text>
        </DialogFadeOverlay>,
      ),
    );

    const backdrop = document.querySelector<HTMLElement>('[data-testid="overlay-backdrop"]')!;
    const layer = document.querySelector<HTMLElement>('[data-testid="overlay"]')!.lastElementChild!;
    expect(Number(getComputedStyle(backdrop).opacity)).toBeLessThan(1);
    expect(Number(getComputedStyle(layer).opacity)).toBeLessThan(1);
  });
});
