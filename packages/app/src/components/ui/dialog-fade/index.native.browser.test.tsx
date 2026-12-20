import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Pressable, Text, View } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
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
const STAGE_STYLE = { position: "relative" as const, width: 320, height: 240 };
const OVERLAY_FILL = { position: "absolute" as const, inset: 0 };

function mountWithUnderneath(inert: boolean, onUnderneathPress: () => void) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() =>
    root?.render(
      <View style={STAGE_STYLE}>
        <Pressable accessibilityRole="button" onPress={onUnderneathPress}>
          <Text>Underneath</Text>
        </Pressable>
        <DialogFadeOverlay
          closing={false}
          inert={inert}
          dim={SHOWN}
          backdropColor="rgba(0,0,0,0.55)"
          style={OVERLAY_FILL}
          layerStyle={undefined}
          testID="overlay"
        >
          <Text>Body</Text>
        </DialogFadeOverlay>
      </View>,
    ),
  );
}

describe("DialogFadeOverlay on native", () => {
  it("hides the card and lets clicks reach controls underneath when inert", async () => {
    const onUnderneathPress = vi.fn();
    mountWithUnderneath(true, onUnderneathPress);

    await expect.element(page.getByText("Body")).not.toBeVisible();
    await page.getByRole("button", { name: "Underneath" }).click();
    expect(onUnderneathPress).toHaveBeenCalledTimes(1);
  });

  it("shows the card and blocks clicks to controls underneath when active", async () => {
    const onUnderneathPress = vi.fn();
    mountWithUnderneath(false, onUnderneathPress);

    await expect.element(page.getByText("Body")).toBeVisible();
    const overlay = page.getByTestId("overlay").element();
    const underneath = page.getByRole("button", { name: "Underneath" }).element();
    const rect = underneath.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    expect(overlay.contains(hit)).toBe(true);
    expect(underneath.contains(hit)).toBe(false);
  });
});
