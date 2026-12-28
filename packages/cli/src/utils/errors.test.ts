import { expect, test } from "vitest";
import { getErrorMessage } from "./errors.js";

test("returns Error.message for Error instances", () => {
  expect(getErrorMessage(new Error("boom"))).toBe("boom");
});

test("stringifies non-Error values", () => {
  expect(getErrorMessage("plain string")).toBe("plain string");
  expect(getErrorMessage(42)).toBe("42");
  expect(getErrorMessage(null)).toBe("null");
});
