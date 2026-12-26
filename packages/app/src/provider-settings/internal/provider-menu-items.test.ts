import { describe, expect, it } from "vitest";
import { readProviderMenuItems } from "./provider-menu-items";

const docsUrl = "https://example.com/docs";

function read(input: Partial<Parameters<typeof readProviderMenuItems>[0]> = {}) {
  return readProviderMenuItems({
    entry: { provider: "claude", docsUrl },
    configured: {},
    duplicates: true,
    removable: false,
    renamable: false,
    ...input,
  });
}

const checkAgain = { kind: "checkAgain" };
const diagnostic = { kind: "diagnostic" };
const docs = { kind: "docs", url: docsUrl };
const remove = { kind: "remove" };
const rename = { kind: "rename" };
const editCommand = { kind: "editCommand" };
const copyOf = (baseId: string) => ({ kind: "duplicate", baseId });

describe("provider menu items", () => {
  it("offers a built-in provider everything but Remove", () => {
    expect(read()).toEqual([checkAgain, copyOf("claude"), diagnostic, docs]);
  });

  it("offers a duplicate another copy of its original, Rename, and Remove", () => {
    expect(
      read({
        entry: { provider: "claude-work", extends: "claude", docsUrl },
        configured: { "claude-work": { extends: "claude" } },
        removable: true,
        renamable: true,
      }),
    ).toEqual([checkAgain, copyOf("claude"), rename, diagnostic, docs, remove]);
  });

  it("offers a registry provider no copy, no docs and no Edit command", () => {
    expect(
      read({
        entry: { provider: "junie" },
        configured: { junie: { extends: "acp", command: ["junie", "--acp"] } },
        removable: true,
      }),
    ).toEqual([checkAgain, diagnostic, remove]);
  });

  it("offers a custom command provider Edit command after Rename", () => {
    expect(
      read({
        entry: { provider: "my-agent" },
        configured: { "my-agent": { extends: "acp", command: ["my-agent", "--acp"] } },
        removable: true,
        renamable: true,
      }),
    ).toEqual([checkAgain, rename, editCommand, diagnostic, remove]);
  });

  it("offers Rename before a copy can be offered", () => {
    expect(read({ configured: null, renamable: true })).toEqual([
      checkAgain,
      rename,
      diagnostic,
      docs,
    ]);
  });

  it("offers no copy before the config has loaded or on a host that cannot duplicate", () => {
    expect(read({ configured: null })).toEqual([checkAgain, diagnostic, docs]);
    expect(read({ duplicates: false })).toEqual([checkAgain, diagnostic, docs]);
  });
});
