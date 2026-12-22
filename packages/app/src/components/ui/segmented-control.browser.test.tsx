import React from "react";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SegmentedControl } from "./segmented-control";

afterEach(cleanup);

describe("SegmentedControl", () => {
  it("marks the selected segment via aria-selected in the default variant", () => {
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

    expect(getByTestId("mode-form").getAttribute("aria-selected")).toBe("true");
    expect(getByTestId("mode-uri").getAttribute("aria-selected")).toBe("false");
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

  it("marks aria-selected and selects segments in the pills variant", () => {
    const onValueChange = vi.fn();
    const onOptionLayout = vi.fn();
    const { getByTestId } = render(
      <SegmentedControl
        variant="pills"
        size="sm"
        testID="filter-tabs"
        value="all"
        onValueChange={onValueChange}
        onOptionLayout={onOptionLayout}
        options={[
          { value: "all", label: "All", testID: "tab-all" },
          { value: "actions", label: "Actions", testID: "tab-actions" },
        ]}
      />,
    );

    const selected = getByTestId("tab-all");
    const unselected = getByTestId("tab-actions");

    expect(selected.getAttribute("aria-selected")).toBe("true");
    expect(unselected.getAttribute("aria-selected")).toBe("false");

    fireEvent.click(unselected);
    expect(onValueChange).toHaveBeenCalledTimes(1);
    expect(onValueChange).toHaveBeenCalledWith("actions");
  });
});
