import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// The native implementation, which iOS, Android and GPUI resolve. Metro's platform extensions pick
// it there, so it is imported by file here. Reanimated runs for real on its web implementation.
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
  // overlay mounted fully opaque and the backdrop landed in one frame.
  it("mounts transparent, so the backdrop and the card fade in together", () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    act(() =>
      root?.render(
        <DialogFadeOverlay closing={false} style={undefined} testID="overlay">
          <Text>Body</Text>
        </DialogFadeOverlay>,
      ),
    );

    const overlay = document.querySelector<HTMLElement>('[data-testid="overlay"]')!;
    expect(Number(getComputedStyle(overlay).opacity)).toBeLessThan(1);
  });
});
