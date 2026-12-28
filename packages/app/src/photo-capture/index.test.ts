import { describe, expect, it } from "vitest";
import * as defaultCapture from "./index";
import * as gpuiCapture from "./index.gpui";
import * as webCapture from "./index.web";

describe("photo capture support", () => {
  it("is off on web and GPUI, which have no system camera", () => {
    expect(defaultCapture.supportsPhotoCapture).toBe(false);
    expect(webCapture.supportsPhotoCapture).toBe(false);
    expect(gpuiCapture.supportsPhotoCapture).toBe(false);
  });
});
