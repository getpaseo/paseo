/**
 * @vitest-environment jsdom
 */
import React from "react";
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DropdownMenu } from "./dropdown-menu";
import { DropdownTrigger, DropdownTriggerView } from "./dropdown-trigger";

beforeEach(() => vi.stubGlobal("React", React));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("DropdownTrigger", () => {
  it("sizes the label to its content without flexGrow so row parents do not stretch it under Yoga StretchFlexBasis", () => {
    const { getByText } = render(
      <DropdownMenu>
        <DropdownTrigger testID="trigger">1 of 2 hosts</DropdownTrigger>
      </DropdownMenu>,
    );

    const style = window.getComputedStyle(getByText("1 of 2 hosts"));
    expect(["", "0"]).toContain(style.flexGrow);
    expect(style.flexShrink).toBe("1");
  });

  it("sizes DropdownTriggerView's label to its content without flexGrow", () => {
    const { getByText } = render(
      <DropdownTriggerView testID="view">All hosts</DropdownTriggerView>,
    );

    const style = window.getComputedStyle(getByText("All hosts"));
    expect(["", "0"]).toContain(style.flexGrow);
    expect(style.flexShrink).toBe("1");
  });
});
