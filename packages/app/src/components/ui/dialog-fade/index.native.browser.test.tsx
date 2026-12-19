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

const SHOWN = { shown: true, animated: true };

function overlay(props: { inert?: boolean; dim?: typeof SHOWN; testID?: string }) {
  return (
    <DialogFadeOverlay
      closing={false}
      inert={props.inert ?? false}
      dim={props.dim ?? SHOWN}
      backdropColor="rgba(0,0,0,0.55)"
      style={undefined}
      layerStyle={undefined}
      testID={props.testID ?? "overlay"}
    >
      <Text>Body</Text>
    </DialogFadeOverlay>
  );
}

function mount(element: React.ReactElement) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root?.render(element));
}

describe("DialogFadeOverlay on native", () => {
  // Reanimated's web timeline does not advance under the test runner, so the ramp itself is
  // checked live on a simulator. What a test can pin is the first frame: before this, the
  // dim mounted fully opaque and the backdrop landed in one frame.
  it("mounts transparent, so the backdrop and the card fade in together", () => {
    mount(overlay({}));

    const backdrop = document.querySelector<HTMLElement>('[data-testid="overlay-backdrop"]')!;
    const layer = document.querySelector<HTMLElement>('[data-testid="overlay-layer"]')!;
    expect(Number(getComputedStyle(backdrop).opacity)).toBeLessThan(1);
    expect(Number(getComputedStyle(layer).opacity)).toBeLessThan(1);
  });

  it("takes no input and shows no card while it only holds the dim", () => {
    mount(overlay({ inert: true }));

    const overlayRoot = document.querySelector<HTMLElement>('[data-testid="overlay"]')!;
    expect(getComputedStyle(overlayRoot).pointerEvents).toBe("none");
    const layer = document.querySelector<HTMLElement>('[data-testid="overlay-layer"]')!;
    expect(getComputedStyle(layer).display).toBe("none");
  });
});
