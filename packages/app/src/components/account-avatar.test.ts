import { describe, expect, it } from "vitest";
import { accountAvatarInitial } from "./account-avatar";

describe("accountAvatarInitial", () => {
  it.each([
    ["mo's laptop", "M"],
    ["  alex", "A"],
    ["   ", "?"],
  ])("takes %j as %j", (label, initial) => {
    expect(accountAvatarInitial(label)).toBe(initial);
  });
});
