import { describe, expect, it } from "vitest";
import { readProviderMenuItems } from "./provider-menu-items";

const docsUrl = "https://example.com/docs";

function read(input: Partial<Parameters<typeof readProviderMenuItems>[0]> = {}) {
  return readProviderMenuItems({
    entry: { provider: "claude", docsUrl },
    configured: {},
    switchable: true,
    enabled: true,
    duplicates: true,
    removable: false,
    renamable: false,
    ...input,
  });
}

const checkAgain = { kind: "checkAgain" };
const diagnostic = { kind: "diagnostic" };
const docs = { kind: "docs", url: docsUrl };
const disable = { kind: "setEnabled", enabled: false };
const enable = { kind: "setEnabled", enabled: true };
const remove = { kind: "remove" };
const rename = { kind: "rename" };
const editCommand = { kind: "editCommand" };
const copyOf = (baseId: string) => ({ kind: "duplicate", baseId });

describe("provider menu items", () => {
  it("offers a built-in provider everything but Remove", () => {
    expect(read()).toEqual({
      actions: [checkAgain, copyOf("claude"), diagnostic, docs],
      standing: [disable],
    });
  });

  it("offers Enable while the provider is off, above Remove", () => {
    expect(read({ enabled: false, removable: true }).standing).toEqual([enable, remove]);
    expect(read({ enabled: true, removable: true }).standing).toEqual([disable, remove]);
  });

  it("offers neither Enable nor Disable until the provider is installed", () => {
    expect(read({ switchable: false, removable: true }).standing).toEqual([remove]);
    expect(read({ switchable: false }).standing).toEqual([]);
  });

  it("offers a duplicate another copy of its original, Rename, and Remove", () => {
    expect(
      read({
        entry: { provider: "claude-work", extends: "claude", docsUrl },
        configured: { "claude-work": { extends: "claude" } },
        removable: true,
        renamable: true,
      }),
    ).toEqual({
      actions: [checkAgain, copyOf("claude"), rename, diagnostic, docs],
      standing: [disable, remove],
    });
  });

  it("offers a registry provider no copy, no docs and no Edit command", () => {
    expect(
      read({
        entry: { provider: "junie" },
        configured: { junie: { extends: "acp", command: ["junie", "--acp"] } },
        removable: true,
      }),
    ).toEqual({ actions: [checkAgain, diagnostic], standing: [disable, remove] });
  });

  it("offers a custom command provider Edit command after Rename", () => {
    expect(
      read({
        entry: { provider: "my-agent" },
        configured: { "my-agent": { extends: "acp", command: ["my-agent", "--acp"] } },
        removable: true,
        renamable: true,
      }),
    ).toEqual({
      actions: [checkAgain, rename, editCommand, diagnostic],
      standing: [disable, remove],
    });
  });

  it("offers Rename before a copy can be offered", () => {
    expect(read({ configured: null, renamable: true }).actions).toEqual([
      checkAgain,
      rename,
      diagnostic,
      docs,
    ]);
  });

  it("offers no copy before the config has loaded or on a host that cannot duplicate", () => {
    expect(read({ configured: null }).actions).toEqual([checkAgain, diagnostic, docs]);
    expect(read({ duplicates: false }).actions).toEqual([checkAgain, diagnostic, docs]);
  });
});
