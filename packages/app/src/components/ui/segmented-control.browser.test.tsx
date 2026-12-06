import React from "react";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Button } from "./button";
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

  it("renders trackless pills with surface3 selected fill and segment size in pills variant", () => {
    const onValueChange = vi.fn();
    const onOptionLayout = vi.fn();
    const { getByTestId } = render(
      <>
        <SegmentedControl
          size="sm"
          testID="track-tabs"
          value="all"
          onValueChange={vi.fn()}
          options={[{ value: "all", label: "All", testID: "track-all" }]}
        />
        <Button size="sm" testID="button-sm">
          All
        </Button>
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
        />
      </>,
    );

    const strip = getByTestId("filter-tabs");
    const selected = getByTestId("tab-all");
    const unselected = getByTestId("tab-actions");
    const trackSegment = getByTestId("track-all");
    const buttonSm = getByTestId("button-sm");

    expect(getComputedStyle(strip).backgroundColor).toBe("rgba(0, 0, 0, 0)");
    expect(getComputedStyle(selected).backgroundColor).toBe("rgb(228, 228, 231)");
    expect(getComputedStyle(unselected).backgroundColor).toBe("rgba(0, 0, 0, 0)");
    expect(selected.getBoundingClientRect().height).toBe(
      trackSegment.getBoundingClientRect().height,
    );
    expect(selected.getBoundingClientRect().height).toBeLessThan(
      buttonSm.getBoundingClientRect().height,
    );
    expect(selected.getAttribute("aria-selected")).toBe("true");
    expect(unselected.getAttribute("aria-selected")).toBe("false");

    fireEvent.click(unselected);
    expect(onValueChange).toHaveBeenCalledTimes(1);
    expect(onValueChange).toHaveBeenCalledWith("actions");
  });
});
