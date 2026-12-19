import { describe, expect, it } from "vitest";
import { accountAvatarInitial } from "./account-avatar";

describe("accountAvatarInitial", () => {
  it("uppercases the first letter", () => {
    expect(accountAvatarInitial("mo's laptop")).toBe("M");
  });

  it("skips leading whitespace", () => {
    expect(accountAvatarInitial("  alex")).toBe("A");
  });

  it("keeps a whole emoji as one character", () => {
    expect(accountAvatarInitial("🦊 Fox")).toBe("🦊");
  });

  it("falls back to a question mark when the account has no name", () => {
    expect(accountAvatarInitial("   ")).toBe("?");
  });
});
