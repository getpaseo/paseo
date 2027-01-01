import { describe, expect, it } from "vitest";
import { focusedModelBrowserControlOwnsEnter } from "./model-browser-focus.gpui";

describe("model-browser-focus (GPUI)", () => {
  it("reports false while overlay key-activation suppression owns Enter on GPUI", () => {
    expect(focusedModelBrowserControlOwnsEnter()).toBe(false);
  });
});
