import { afterEach, describe, expect, it, vi } from "vitest";
import type { MenuEntry } from "@getpaseo/plugin/client/ui";
import { encodeMenuPath, normalizeMenuEntries, safeEvaluateMenuBuilder } from "./normalize";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("normalizeMenuEntries and safeEvaluateMenuBuilder", () => {
  it("returns an empty snapshot for empty, non-array, non-function, or throwing builders without crashing", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(normalizeMenuEntries([]).entries).toEqual([]);
    expect(normalizeMenuEntries(null as unknown as readonly MenuEntry[]).entries).toEqual([]);
    expect(normalizeMenuEntries("bad" as unknown as readonly MenuEntry[]).entries).toEqual([]);
    expect(
      safeEvaluateMenuBuilder(() => {
        throw new Error("builder blew up");
      }).entries,
    ).toEqual([]);
    expect(safeEvaluateMenuBuilder(null as unknown as () => readonly MenuEntry[]).entries).toEqual(
      [],
    );
    expect(warn).toHaveBeenCalled();
  });

  it("filters hidden items, trims leading/trailing separators, and collapses consecutive separators", () => {
    const onPin = vi.fn();
    const onArchive = vi.fn();
    const snapshot = normalizeMenuEntries([
      { kind: "separator", id: "leading" },
      { kind: "item", id: "hidden", title: "Hidden", visible: false, onPress: vi.fn() },
      { kind: "separator", id: "still-leading" },
      { kind: "item", id: "pin", title: "Pin", onPress: onPin },
      { kind: "separator", id: "sep-1" },
      { kind: "separator", id: "sep-2" },
      { kind: "item", id: "archive", title: "Archive", tone: "danger", onPress: onArchive },
      { kind: "separator", id: "trailing" },
    ]);

    expect(snapshot.entries.map((entry) => entry.id)).toEqual(["pin", "sep-1", "archive"]);
    expect(snapshot.actions.get("pin")).toBe(onPin);
    expect(snapshot.actions.get("archive")).toBe(onArchive);
  });

  it("skips malformed entries, duplicate IDs at the same level, and empty submenus", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const firstPress = vi.fn();
    const duplicatePress = vi.fn();

    const snapshot = normalizeMenuEntries([
      null as unknown as MenuEntry,
      { kind: "item", id: "  ", title: "Blank ID", onPress: vi.fn() },
      { kind: "item", id: "blank-title", title: "   ", onPress: vi.fn() },
      { kind: "item", id: "no-handler", title: "No handler" } as unknown as MenuEntry,
      { kind: "unknown", id: "bad-kind", title: "Bad" } as unknown as MenuEntry,
      { kind: "label", id: "bad-label", title: "" },
      { kind: "item", id: "dup", title: "First", onPress: firstPress },
      { kind: "item", id: "dup", title: "Second", onPress: duplicatePress },
      {
        kind: "menu",
        id: "empty-sub",
        title: "Empty",
        items: [{ kind: "item", id: "gone", title: "Gone", visible: false, onPress: vi.fn() }],
      },
      { kind: "label", id: "header", title: "Actions" },
    ]);

    expect(snapshot.entries.map((entry) => entry.id)).toEqual(["dup", "header"]);
    expect(snapshot.actions.get("dup")).toBe(firstPress);
    expect(warn).toHaveBeenCalled();
  });

  it("encodes nested submenu paths without collisions and guards cyclic and overly deep acyclic chains", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const rootAction = vi.fn();
    const nestedAction = vi.fn();
    const tooDeepAction = vi.fn();
    const siblingAction = vi.fn();

    // Cyclic array reference must not stack-overflow.
    const cyclicItems: MenuEntry[] = [];
    cyclicItems.push({ kind: "menu", id: "loop", title: "Loop", items: cyclicItems });

    // Build an acyclic chain 12 levels deep (past MAX_MENU_DEPTH = 10).
    let deepChain: MenuEntry = {
      kind: "item",
      id: "too-deep-leaf",
      title: "Too deep",
      onPress: tooDeepAction,
    };
    for (let depth = 11; depth >= 0; depth -= 1) {
      deepChain = {
        kind: "menu",
        id: `lvl-${depth}`,
        title: `Level ${depth}`,
        items: [deepChain],
      };
    }

    const snapshot = normalizeMenuEntries([
      { kind: "item", id: "a/b", title: "Root slash", onPress: rootAction },
      {
        kind: "menu",
        id: "a",
        title: "Folder A",
        items: [
          {
            kind: "menu",
            id: "b",
            title: "Sub B",
            items: [{ kind: "item", id: "leaf", title: "Leaf", onPress: nestedAction }],
          },
        ],
      },
      { kind: "menu", id: "cycle", title: "Cycle", items: cyclicItems },
      deepChain,
      { kind: "item", id: "valid-sibling", title: "Valid sibling", onPress: siblingAction },
    ]);

    expect(encodeMenuPath(["a/b"])).not.toBe(encodeMenuPath(["a", "b"]));
    expect(snapshot.actions.get(encodeMenuPath(["a/b"]))).toBe(rootAction);
    expect(snapshot.actions.get(encodeMenuPath(["a", "b", "leaf"]))).toBe(nestedAction);
    expect(snapshot.actions.get("valid-sibling")).toBe(siblingAction);
    // The 12-level chain has no leaf within MAX_MENU_DEPTH, so the empty chain is omitted while its sibling survives.
    expect(snapshot.entries.map((entry) => entry.id)).toEqual(["a/b", "a", "valid-sibling"]);
    expect(Array.from(snapshot.actions.values())).not.toContain(tooDeepAction);
    expect(warn).toHaveBeenCalled();
  });

  it("drops invalid icons while preserving valid Lucide, SVG, and component icons", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const CustomIcon = () => null;
    const snapshot = normalizeMenuEntries([
      {
        kind: "item",
        id: "bad-icon",
        title: "Bad icon",
        icon: { svg: "<script/>" },
        onPress: vi.fn(),
      },
      { kind: "item", id: "lucide", title: "Pin", icon: "Pin", onPress: vi.fn() },
      {
        kind: "item",
        id: "svg",
        title: "Svg",
        icon: { svg: '<svg viewBox="0 0 16 16"><path d="M0 0h16"/></svg>' },
        onPress: vi.fn(),
      },
      { kind: "item", id: "comp", title: "Comp", icon: CustomIcon, onPress: vi.fn() },
    ]);

    const items = snapshot.entries.filter((entry) => entry.kind === "item");
    expect(items[0]?.icon).toBeUndefined();
    expect(items[1]?.icon).toBe("Pin");
    expect(items[2]?.icon).toEqual({ svg: '<svg viewBox="0 0 16 16"><path d="M0 0h16"/></svg>' });
    expect(items[3]?.icon).toBe(CustomIcon);
    expect(warn).toHaveBeenCalled();
  });
});
