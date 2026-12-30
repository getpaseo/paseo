import { describe, expect, it } from "vitest";
import { focusedControlOwnsEnter, submitEditingOwnsEnter } from "./focused-control.gpui";

describe("add-project-flow focused-control (GPUI)", () => {
  it("leaves Enter submission to the sheet overlay instead of TextInput onSubmitEditing", () => {
    expect(submitEditingOwnsEnter).toBe(false);
    expect(focusedControlOwnsEnter()).toBe(false);
  });
});
