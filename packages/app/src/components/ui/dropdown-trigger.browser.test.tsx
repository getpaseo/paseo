import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { DropdownMenu } from "./dropdown-menu";
import { DropdownTrigger, DropdownTriggerView } from "./dropdown-trigger";

afterEach(cleanup);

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
});
