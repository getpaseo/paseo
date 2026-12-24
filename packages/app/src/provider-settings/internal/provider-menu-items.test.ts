import { describe, expect, it } from "vitest";
import { readProviderMenuItems } from "./provider-menu-items";

const docsUrl = "https://example.com/docs";

function read(input: Partial<Parameters<typeof readProviderMenuItems>[0]> = {}) {
  return readProviderMenuItems({
    entry: { provider: "claude", docsUrl },
    configured: {},
    duplicates: true,
    removable: false,
    ...input,
  });
}

describe("provider menu items", () => {
  it("offers a built-in provider everything but Remove", () => {
    expect(read()).toEqual(["checkAgain", "duplicate", "diagnostic", "docs"]);
  });

  it("offers a duplicate another copy of its original, and Remove", () => {
    expect(
      read({
        entry: { provider: "claude-work", extends: "claude", docsUrl },
        configured: { "claude-work": { extends: "claude" } },
        removable: true,
      }),
    ).toEqual(["checkAgain", "duplicate", "diagnostic", "docs", "remove"]);
  });

  it("offers a registry provider no copy and no docs", () => {
    expect(
      read({
        entry: { provider: "junie" },
        configured: { junie: { extends: "acp" } },
        removable: true,
      }),
    ).toEqual(["checkAgain", "diagnostic", "remove"]);
  });

  it("offers no copy before the config has loaded or on a host that cannot duplicate", () => {
    expect(read({ configured: null })).toEqual(["checkAgain", "diagnostic", "docs"]);
    expect(read({ duplicates: false })).toEqual(["checkAgain", "diagnostic", "docs"]);
  });
});
