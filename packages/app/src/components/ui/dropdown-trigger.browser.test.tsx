import { cleanup, render } from "@testing-library/react";
import { View } from "react-native";
import { UnistylesRuntime } from "react-native-unistyles";
import { afterEach, describe, expect, it } from "vitest";
import { page } from "vitest/browser";
import { DropdownMenu } from "./dropdown-menu";
import { DropdownTrigger, DropdownTriggerView } from "./dropdown-trigger";

const stageStyle = { padding: 24, gap: 12, alignItems: "flex-start" } as const;
const outsideStyle = { width: 24, height: 24 } as const;

afterEach(() => {
  cleanup();
  UnistylesRuntime.setTheme("light");
});

describe("DropdownTrigger", () => {
  it("sizes the label to its content without flexGrow so row parents do not stretch it under Yoga StretchFlexBasis", () => {
    const { getByText } = render(
      <DropdownMenu>
        <DropdownTrigger testID="trigger">1 of 2 hosts</DropdownTrigger>
      </DropdownMenu>,
    );

    const style = getComputedStyle(getByText("1 of 2 hosts"));
    expect(style.flexGrow).toBe("0");
    expect(style.flexShrink).toBe("1");
  });

  it("sizes DropdownTriggerView's label to its content without flexGrow", () => {
    const { getByText } = render(
      <DropdownTriggerView testID="view">All hosts</DropdownTriggerView>,
    );

    const style = getComputedStyle(getByText("All hosts"));
    expect(style.flexGrow).toBe("0");
    expect(style.flexShrink).toBe("1");
  });

  it("applies hover and open styling to DropdownTriggerView only when enabled", () => {
    UnistylesRuntime.setTheme("darkPureBlack");
    const { getByTestId } = render(
      <View>
        <DropdownTriggerView testID="view-rest">Rest</DropdownTriggerView>
        <DropdownTriggerView hovered testID="view-hovered">
          Hovered
        </DropdownTriggerView>
        <DropdownTriggerView open testID="view-open">
          Open
        </DropdownTriggerView>
        <DropdownTriggerView hovered open disabled testID="view-disabled">
          Disabled
        </DropdownTriggerView>
      </View>,
    );

    const rest = getComputedStyle(getByTestId("view-rest"));
    const hovered = getComputedStyle(getByTestId("view-hovered"));
    const open = getComputedStyle(getByTestId("view-open"));
    const disabled = getComputedStyle(getByTestId("view-disabled"));

    expect(hovered.backgroundColor).not.toBe(rest.backgroundColor);
    expect(hovered.borderTopColor).not.toBe(rest.borderTopColor);
    expect(open.backgroundColor).toBe(hovered.backgroundColor);
    expect(open.borderTopColor).toBe(hovered.borderTopColor);
    expect(open.opacity).toBe("1");
    expect(disabled.backgroundColor).toBe(rest.backgroundColor);
    expect(disabled.borderTopColor).toBe(rest.borderTopColor);
  });

  it.each(["light", "darkTeal", "darkPureBlack"] as const)(
    "applies hover background and border feedback on enabled triggers and suppresses it when disabled in %s",
    async (themeName) => {
      UnistylesRuntime.setTheme(themeName);
      const { getByTestId } = render(
        <View style={stageStyle}>
          <View testID="outside" style={outsideStyle} />
          <DropdownMenu>
            <DropdownTrigger testID="enabled-trigger">Enabled</DropdownTrigger>
          </DropdownMenu>
          <DropdownMenu>
            <DropdownTrigger disabled testID="disabled-trigger">
              Disabled
            </DropdownTrigger>
          </DropdownMenu>
        </View>,
      );

      const outside = page.getByTestId("outside");
      await outside.hover();

      const enabled = getByTestId("enabled-trigger");
      const restBg = getComputedStyle(enabled).backgroundColor;
      const restBorder = getComputedStyle(enabled).borderTopColor;

      await page.getByTestId("enabled-trigger").hover();
      await expect
        .poll(() => ({
          bg: getComputedStyle(enabled).backgroundColor,
          border: getComputedStyle(enabled).borderTopColor,
        }))
        .not.toEqual({ bg: restBg, border: restBorder });

      await outside.hover();
      await expect
        .poll(() => ({
          bg: getComputedStyle(enabled).backgroundColor,
          border: getComputedStyle(enabled).borderTopColor,
        }))
        .toEqual({ bg: restBg, border: restBorder });

      const disabled = getByTestId("disabled-trigger");
      const disabledBg = getComputedStyle(disabled).backgroundColor;
      const disabledBorder = getComputedStyle(disabled).borderTopColor;
      await page.getByTestId("disabled-trigger").hover({ force: true });
      expect(getComputedStyle(disabled).backgroundColor).toBe(disabledBg);
      expect(getComputedStyle(disabled).borderTopColor).toBe(disabledBorder);
    },
  );
});
