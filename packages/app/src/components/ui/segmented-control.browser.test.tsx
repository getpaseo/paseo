import React from "react";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SegmentedControl } from "./segmented-control";

afterEach(cleanup);

describe("SegmentedControl", () => {
  it("renders a recessed surface2 pill track with an elevated surface0 selected thumb in light theme", () => {
    const { getByTestId } = render(
      <SegmentedControl
        testID="mode-picker"
        value="form"
        onValueChange={vi.fn()}
        options={[
          { value: "form", label: "Form", testID: "mode-form" },
          { value: "uri", label: "URI", testID: "mode-uri" },
        ]}
      />,
    );

    const track = getByTestId("mode-picker");
    const selected = getByTestId("mode-form");
    const unselected = getByTestId("mode-uri");

    const trackStyle = getComputedStyle(track);
    const selectedStyle = getComputedStyle(selected);
    const unselectedStyle = getComputedStyle(unselected);

    expect(trackStyle.backgroundColor).toBe("rgb(244, 244, 245)");
    expect(trackStyle.paddingTop).toBe("2px");
    expect(selectedStyle.backgroundColor).toBe("rgb(255, 255, 255)");
    expect(unselectedStyle.backgroundColor).toBe("rgba(0, 0, 0, 0)");
    expect(selected.getAttribute("aria-selected")).toBe("true");
    expect(unselected.getAttribute("aria-selected")).toBe("false");
  });

  it("calls onValueChange only when clicking an enabled unselected segment", () => {
    const onValueChange = vi.fn();
    const { getByTestId } = render(
      <SegmentedControl
        testID="mode-picker"
        value="form"
        onValueChange={onValueChange}
        options={[
          { value: "form", label: "Form", testID: "mode-form" },
          { value: "uri", label: "URI", testID: "mode-uri" },
          { value: "ssh", label: "SSH", testID: "mode-ssh", disabled: true },
        ]}
      />,
    );

    fireEvent.click(getByTestId("mode-form"));
    expect(onValueChange).not.toHaveBeenCalled();

    fireEvent.click(getByTestId("mode-ssh"));
    expect(onValueChange).not.toHaveBeenCalled();

    fireEvent.click(getByTestId("mode-uri"));
    expect(onValueChange).toHaveBeenCalledTimes(1);
    expect(onValueChange).toHaveBeenCalledWith("uri");
  });
});
