import { expect, test } from "vitest";
import { parseSafeInteger } from "./integer.js";

test.each(["", " 2", "+2", "2runs", "2.5", "3.0", "1e2", "9007199254740992"])(
  "rejects %j for both signed and unsigned flags",
  (value) => {
    expect(parseSafeInteger(value)).toBeUndefined();
    expect(parseSafeInteger(value, { signed: true })).toBeUndefined();
  },
);

test("only signed flags allow a leading minus", () => {
  expect(parseSafeInteger("-1")).toBeUndefined();
  expect(parseSafeInteger("-1", { signed: true })).toBe(-1);
  expect(parseSafeInteger("0")).toBe(0);
  expect(parseSafeInteger("9007199254740991")).toBe(Number.MAX_SAFE_INTEGER);
});
