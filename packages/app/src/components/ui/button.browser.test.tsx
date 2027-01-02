import { fireEvent } from "@testing-library/react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { View } from "react-native";
import { UnistylesRuntime } from "react-native-unistyles";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { Button } from "./button";

type TestTheme = "light" | "darkTeal" | "darkPureBlack";
type ButtonVariant = "default" | "secondary" | "outline" | "ghost" | "destructive";

const THEMES: readonly TestTheme[] = ["light", "darkTeal", "darkPureBlack"];
const VARIANTS: readonly ButtonVariant[] = [
  "default",
  "secondary",
  "outline",
  "ghost",
  "destructive",
];

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  UnistylesRuntime.setTheme("light");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  UnistylesRuntime.setTheme("light");
});

function readSnapshot(testID: string) {
  const button = container.querySelector<HTMLElement>(`[data-testid="${testID}"]`);
  if (!button) throw new Error(`Expected button "${testID}"`);
  const text = button.querySelector<HTMLElement>('[dir="auto"]') ?? button;
  const buttonStyle = getComputedStyle(button);
  const textStyle = getComputedStyle(text);
  return {
    backgroundColor: buttonStyle.backgroundColor,
    borderColor: buttonStyle.borderTopColor,
    opacity: buttonStyle.opacity,
    color: textStyle.color,
  };
}

const stageStyle = { padding: 24, gap: 12, alignItems: "flex-start" } as const;
const outsideStyle = { width: 24, height: 24 } as const;
const rowStyle = { flexDirection: "row", gap: 12 } as const;

function renderHarness(themeName: TestTheme) {
  act(() => {
    UnistylesRuntime.setTheme(themeName);
    root.render(
      <View style={stageStyle}>
        <View testID="outside" style={outsideStyle} />
        {VARIANTS.map((variant) => (
          <View key={variant} style={rowStyle}>
            <Button variant={variant} testID={`btn-${variant}`} onPress={vi.fn()}>
              Action
            </Button>
            <Button variant={variant} disabled testID={`btn-${variant}-disabled`} onPress={vi.fn()}>
              Disabled
            </Button>
          </View>
        ))}
        <Button variant="default" loading testID="btn-loading" onPress={vi.fn()}>
          Saving
        </Button>
      </View>,
    );
  });
}

describe("Button hover and disabled states", () => {
  it.each(THEMES)(
    "applies distinct visual hover feedback on every enabled variant in %s and restores on leave",
    async (themeName) => {
      renderHarness(themeName);
      const outside = page.getByTestId("outside");
      await outside.hover();

      for (const variant of VARIANTS) {
        const testID = `btn-${variant}`;
        const rest = readSnapshot(testID);

        await page.getByTestId(testID).hover();
        await expect
          .poll(() => {
            const hovered = readSnapshot(testID);
            if (variant === "outline") {
              return (
                hovered.backgroundColor !== rest.backgroundColor &&
                hovered.borderColor !== rest.borderColor
              );
            }
            if (variant === "ghost") {
              return (
                hovered.backgroundColor !== rest.backgroundColor && hovered.color !== rest.color
              );
            }
            return hovered.backgroundColor !== rest.backgroundColor;
          })
          .toBe(true);

        await outside.hover();
        await expect.poll(() => readSnapshot(testID)).toEqual(rest);
      }
    },
  );

  it("layers pressed feedback on top of hover on enabled buttons without altering disabled buttons", async () => {
    renderHarness("darkPureBlack");
    const outside = page.getByTestId("outside");
    await outside.hover();

    const enabledButton = container.querySelector<HTMLElement>('[data-testid="btn-default"]')!;
    await page.getByTestId("btn-default").hover();
    await expect.poll(() => readSnapshot("btn-default").opacity).toBe("1");

    fireEvent.mouseDown(enabledButton, { button: 0 });
    await expect.poll(() => readSnapshot("btn-default").opacity).toBe("0.85");

    fireEvent.mouseUp(enabledButton, { button: 0 });
    await expect.poll(() => readSnapshot("btn-default").opacity).toBe("1");
  });

  it.each(THEMES)(
    "does not apply hover feedback when disabled or loading in %s",
    async (themeName) => {
      renderHarness(themeName);
      const outside = page.getByTestId("outside");
      await outside.hover();

      for (const variant of VARIANTS) {
        const testID = `btn-${variant}-disabled`;
        const rest = readSnapshot(testID);
        expect(rest.opacity).toBe("0.5");

        await page.getByTestId(testID).hover({ force: true });
        expect(readSnapshot(testID)).toEqual(rest);
      }

      const loadingRest = readSnapshot("btn-loading");
      expect(loadingRest.opacity).toBe("0.5");
      await page.getByTestId("btn-loading").hover({ force: true });
      expect(readSnapshot("btn-loading")).toEqual(loadingRest);
    },
  );
});
