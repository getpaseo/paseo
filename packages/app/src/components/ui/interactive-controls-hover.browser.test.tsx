import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text, View } from "react-native";
import { UnistylesRuntime } from "react-native-unistyles";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { SegmentedControl } from "./segmented-control";
import { SteppedSlider } from "./stepped-slider";
import { ToolbarLabelTrigger } from "./toolbar-label-trigger";

const sliderStageStyle = { padding: 24, gap: 16, width: 240 } as const;
const stackStageStyle = { padding: 24, gap: 12, alignItems: "flex-start" } as const;
const outsideStyle = { width: 24, height: 24 } as const;

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  UnistylesRuntime.setTheme("darkPureBlack");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  UnistylesRuntime.setTheme("light");
});

describe("Sibling interactive controls hover and disabled states", () => {
  it("applies hover feedback to SteppedSlider capsule and fill when enabled and ignores hover when disabled", async () => {
    act(() => {
      root.render(
        <View style={sliderStageStyle}>
          <View testID="outside" style={outsideStyle} />
          <SteppedSlider
            testID="slider-enabled"
            value="med"
            onValueChange={vi.fn()}
            options={[
              { value: "low", label: "Low" },
              { value: "med", label: "Medium" },
              { value: "high", label: "High" },
            ]}
          />
          <SteppedSlider
            testID="slider-disabled"
            value="med"
            disabled
            onValueChange={vi.fn()}
            options={[
              { value: "low", label: "Low" },
              { value: "med", label: "Medium" },
              { value: "high", label: "High" },
            ]}
          />
        </View>,
      );
    });

    const outside = page.getByTestId("outside");
    await outside.hover();

    const enabledCapsule = container.querySelector<HTMLElement>(
      '[data-testid="slider-enabled-capsule"]',
    );
    const enabledFill = container.querySelector<HTMLElement>('[data-testid="slider-enabled-fill"]');
    if (!enabledCapsule || !enabledFill) {
      throw new Error("Expected slider capsule and fill elements");
    }

    const restCapsuleBg = getComputedStyle(enabledCapsule).backgroundColor;
    const restFillBg = getComputedStyle(enabledFill).backgroundColor;

    await page.getByTestId("slider-enabled").hover();
    await expect
      .poll(() => ({
        capsule: getComputedStyle(enabledCapsule).backgroundColor,
        fill: getComputedStyle(enabledFill).backgroundColor,
      }))
      .not.toEqual({ capsule: restCapsuleBg, fill: restFillBg });

    await outside.hover();
    await expect
      .poll(() => ({
        capsule: getComputedStyle(enabledCapsule).backgroundColor,
        fill: getComputedStyle(enabledFill).backgroundColor,
      }))
      .toEqual({ capsule: restCapsuleBg, fill: restFillBg });

    const disabledCapsule = container.querySelector<HTMLElement>(
      '[data-testid="slider-disabled-capsule"]',
    );
    const disabledFill = container.querySelector<HTMLElement>(
      '[data-testid="slider-disabled-fill"]',
    );
    if (!disabledCapsule || !disabledFill) {
      throw new Error("Expected disabled slider capsule and fill elements");
    }
    const disabledRestCapsuleBg = getComputedStyle(disabledCapsule).backgroundColor;
    const disabledRestFillBg = getComputedStyle(disabledFill).backgroundColor;

    await page.getByTestId("slider-disabled").hover({ force: true });
    expect(getComputedStyle(disabledCapsule).backgroundColor).toBe(disabledRestCapsuleBg);
    expect(getComputedStyle(disabledFill).backgroundColor).toBe(disabledRestFillBg);
  });

  it("highlights enabled ToolbarLabelTrigger on hover and suppresses highlight when disabled", async () => {
    act(() => {
      root.render(
        <View style={stackStageStyle}>
          <View testID="outside" style={outsideStyle} />
          <ToolbarLabelTrigger testID="trigger-enabled" onPress={vi.fn()}>
            {(highlighted) => (
              <Text testID="trigger-enabled-state">{highlighted ? "on" : "off"}</Text>
            )}
          </ToolbarLabelTrigger>
          <ToolbarLabelTrigger testID="trigger-disabled" disabled onPress={vi.fn()}>
            {(highlighted) => (
              <Text testID="trigger-disabled-state">{highlighted ? "on" : "off"}</Text>
            )}
          </ToolbarLabelTrigger>
        </View>,
      );
    });

    const outside = page.getByTestId("outside");
    await outside.hover();

    const enabledEl = container.querySelector<HTMLElement>('[data-testid="trigger-enabled"]')!;
    const restBg = getComputedStyle(enabledEl).backgroundColor;

    await page.getByTestId("trigger-enabled").hover();
    await expect.poll(() => getComputedStyle(enabledEl).backgroundColor).not.toBe(restBg);
    expect(container.querySelector('[data-testid="trigger-enabled-state"]')?.textContent).toBe(
      "on",
    );

    await outside.hover();
    await expect.poll(() => getComputedStyle(enabledEl).backgroundColor).toBe(restBg);

    const disabledEl = container.querySelector<HTMLElement>('[data-testid="trigger-disabled"]')!;
    const disabledRestBg = getComputedStyle(disabledEl).backgroundColor;
    await page.getByTestId("trigger-disabled").hover({ force: true });
    expect(getComputedStyle(disabledEl).backgroundColor).toBe(disabledRestBg);
    expect(container.querySelector('[data-testid="trigger-disabled-state"]')?.textContent).toBe(
      "off",
    );
  });

  it("highlights enabled unselected SegmentedControl segments on hover and suppresses hover on disabled segments", async () => {
    act(() => {
      root.render(
        <View style={stackStageStyle}>
          <View testID="outside" style={outsideStyle} />
          <SegmentedControl
            value="one"
            onValueChange={vi.fn()}
            options={[
              { value: "one", label: "One", testID: "seg-one" },
              { value: "two", label: "Two", testID: "seg-two" },
              { value: "three", label: "Three", testID: "seg-three", disabled: true },
            ]}
          />
        </View>,
      );
    });

    const outside = page.getByTestId("outside");
    await outside.hover();

    const enabledSeg = container.querySelector<HTMLElement>('[data-testid="seg-two"]')!;
    const disabledSeg = container.querySelector<HTMLElement>('[data-testid="seg-three"]')!;
    const restEnabledBg = getComputedStyle(enabledSeg).backgroundColor;
    const restDisabledBg = getComputedStyle(disabledSeg).backgroundColor;

    await page.getByTestId("seg-two").hover();
    await expect.poll(() => getComputedStyle(enabledSeg).backgroundColor).not.toBe(restEnabledBg);

    await outside.hover();
    await expect.poll(() => getComputedStyle(enabledSeg).backgroundColor).toBe(restEnabledBg);

    await page.getByTestId("seg-three").hover({ force: true });
    expect(getComputedStyle(disabledSeg).backgroundColor).toBe(restDisabledBg);
  });
});
