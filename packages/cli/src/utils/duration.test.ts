import { expect, it } from "vitest";
import { parseDuration } from "./duration.js";

it("accepts adjacent duration parts but rejects spaces between them", () => {
  expect(parseDuration(" 1d12h ")).toBe(129_600_000);
  expect(() => parseDuration("1h 30m")).toThrow("Invalid duration format");
});
