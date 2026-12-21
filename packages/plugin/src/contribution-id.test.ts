import { describe, expect, it } from "vitest";
import { CONTRIBUTION_ID, assertContributionId } from "./contribution-id.js";

describe("CONTRIBUTION_ID", () => {
  it.each(["a", "main", "my-panel", "panel-2", "a1-b2-c3"])("matches %j", (value) => {
    expect(CONTRIBUTION_ID.test(value)).toBe(true);
  });

  it.each([
    "team-collab.bots.learning",
    "my.sidebar",
    "my_panel",
    "Main",
    "1panel",
    "-panel",
    "",
    "my panel",
    "my/panel",
  ])("rejects %j", (value) => {
    expect(CONTRIBUTION_ID.test(value)).toBe(false);
  });
});

describe("assertContributionId", () => {
  it("returns valid trimmed ids", () => {
    expect(assertContributionId("main", "screen id")).toBe("main");
    expect(assertContributionId("  my-panel \t\n", "workspace panel id")).toBe("my-panel");
  });

  it.each([
    "team-collab.bots.learning",
    "my.sidebar",
    "my_panel",
    "Main",
    "1panel",
    "-panel",
    "",
    "   ",
    "my panel",
    "my/panel",
  ])("throws Invalid <label>: <value> for %j", (value) => {
    expect(() => assertContributionId(value, "screen id")).toThrow(`Invalid screen id: ${value}`);
  });

  it.each([
    [undefined, "undefined"],
    [null, "null"],
    [123, "123"],
    [{}, "[object Object]"],
    [Symbol("id"), "Symbol(id)"],
  ])("throws Invalid <label>: <String(value)> for non-string %p", (value, formatted) => {
    expect(() => assertContributionId(value as unknown as string, "screen id")).toThrow(
      `Invalid screen id: ${formatted}`,
    );
  });
});
