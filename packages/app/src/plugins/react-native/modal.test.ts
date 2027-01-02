import { expect, it } from "vitest";
import { resolveModalDesktopHeight } from "./modal";

it("only fills a non-scrolling modal when content sizing was not requested", () => {
  expect(resolveModalDesktopHeight(false, undefined)).toBe("85%");
  expect(resolveModalDesktopHeight(false, "content")).toBeUndefined();
  expect(resolveModalDesktopHeight(true, "fill")).toBeUndefined();
});
