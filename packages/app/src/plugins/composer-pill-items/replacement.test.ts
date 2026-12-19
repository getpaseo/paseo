import { describe, expect, it } from "vitest";
import type { InstalledPlugin, PluginComposerPillItemContribution } from "../types";
import { isPlainComposerPillItem, resolveSubagentsPill, subagentsPillOffers } from "./replacement";

const Component = () => null;

function item(
  id: string,
  replaces?: PluginComposerPillItemContribution["replaces"],
): PluginComposerPillItemContribution {
  return {
    id,
    title: `Title ${id}`,
    Component,
    ...(replaces ? { replaces } : {}),
  };
}

function plugin(
  id: string,
  serverId: string,
  composerPillItems: PluginComposerPillItemContribution[],
): InstalledPlugin {
  return {
    id,
    serverId,
    locale: "en",
    i18n: { resolve: (text: string) => text },
    composerPillItems,
  } as unknown as InstalledPlugin;
}

describe("subagents pill replacement", () => {
  const tree = plugin("acme-tree", "host-a", [item("agents", "subagents"), item("inbox")]);
  const treeOnB = plugin("acme-tree", "host-b", [item("agents", "subagents")]);
  const other = plugin("other", "host-a", [item("fanout", "subagents")]);

  it("lists each offering item once across hosts, and never a plain item", () => {
    expect(
      subagentsPillOffers([tree, treeOnB, other]).map(({ id, title }) => ({
        id,
        title,
      })),
    ).toEqual([
      { id: "acme-tree/agents", title: "Title agents" },
      { id: "other/fanout", title: "Title fanout" },
    ]);
    expect(subagentsPillOffers([plugin("plain", "host-a", [item("inbox")])])).toEqual([]);
  });

  it("resolves the picked item on the agent's host", () => {
    const picked = resolveSubagentsPill([tree, other], "host-a", "acme-tree/agents");
    expect(picked?.plugin).toBe(tree);
    expect(picked?.item.id).toBe("agents");
    expect(resolveSubagentsPill([tree, treeOnB], "host-b", "acme-tree/agents")?.plugin).toBe(
      treeOnB,
    );
  });

  it("fails open to Paseo's pill whenever the pick can't be honoured", () => {
    // Paseo picked: no plugin item, even when one offers.
    expect(resolveSubagentsPill([tree], "host-a", "paseo")).toBeNull();
    // The plugin is removed or disabled (not installed on this host).
    expect(resolveSubagentsPill([], "host-a", "acme-tree/agents")).toBeNull();
    expect(resolveSubagentsPill([treeOnB], "host-a", "acme-tree/agents")).toBeNull();
    // The item still exists but no longer offers to replace the pill.
    const demoted = plugin("acme-tree", "host-a", [item("agents")]);
    expect(resolveSubagentsPill([demoted], "host-a", "acme-tree/agents")).toBeNull();
    // A plain item can't be picked into the slot by id.
    expect(resolveSubagentsPill([tree], "host-a", "acme-tree/inbox")).toBeNull();
  });

  it("keeps offering items out of the ordinary pill row", () => {
    expect(isPlainComposerPillItem(item("inbox"))).toBe(true);
    expect(isPlainComposerPillItem(item("agents", "subagents"))).toBe(false);
  });
});
