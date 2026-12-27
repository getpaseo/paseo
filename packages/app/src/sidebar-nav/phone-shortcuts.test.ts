import { expect, it } from "vitest";
import { arrangeSidebarItems } from "./arrangement";
import { testFooterSidebarGroup, testHeaderSidebarGroup } from "./testing";
import {
  editPhoneShortcuts,
  resolvePhoneShortcuts,
  type ShortcutPreference,
} from "./phone-shortcuts";

const arrangement = arrangeSidebarItems("compact", {
  pluginGroups: {
    header: [testHeaderSidebarGroup("sample", "tools")],
    footer: [testFooterSidebarGroup("sample", "tools", "icon")],
  },
  preferences: { header: [{ key: "plugin:sample:tools", visible: false }], footer: [] },
});
const start = { iosSidebarShortcuts: [], sidebarFooterItems: [] };
const initial = (iosSidebarShortcuts: ShortcutPreference[]) => ({ ...start, iosSidebarShortcuts });
it("puts builtins in More and respects old plugin visibility and section identity", () => {
  const items = resolvePhoneShortcuts(arrangement, start);
  expect(items.main).toEqual([]);
  expect(items.more.map((row) => row.key)).toEqual([
    "hosts",
    "settings",
    "usage",
    "archived",
    "schedules",
    "plugins",
    "footer:plugin:sample:tools",
    "add-project",
  ]);
  expect(items.hidden.map((row) => row.key)).toEqual(["header:plugin:sample:tools"]);
});
it("moves and reorders actions and plugins without duplicates or losing offline plugins", () => {
  const a = initial([{ key: "not-connected", place: "main" }]);
  const b = { ...a, ...editPhoneShortcuts(arrangement, a, "archived", "main") };
  const c = { ...b, ...editPhoneShortcuts(arrangement, b, "footer:plugin:sample:tools", "main") };
  const d = { ...c, ...editPhoneShortcuts(arrangement, c, "archived", "down") };
  expect(d.iosSidebarShortcuts[0]).toEqual(a.iosSidebarShortcuts[0]);
  const rows = resolvePhoneShortcuts(arrangement, d);
  expect(rows.main.map((row) => row.key)).toEqual(["footer:plugin:sample:tools", "archived"]);
  expect(rows.more.some((row) => row.key === "archived")).toBe(false);
  const e = { ...d, ...editPhoneShortcuts(arrangement, d, "archived", "more") };
  expect(
    resolvePhoneShortcuts(arrangement, e).more.filter((row) => row.key === "archived"),
  ).toHaveLength(1);
  expect(editPhoneShortcuts(arrangement, e, "not-connected", "more")).toEqual({});
});
it("keeps settings reachable and syncs Usage with its existing pin action", () => {
  expect(editPhoneShortcuts(arrangement, start, "settings", "hidden")).toEqual({});
  expect(editPhoneShortcuts(arrangement, start, "usage", "hidden")).toEqual({});
  const pinned = { ...start, ...editPhoneShortcuts(arrangement, start, "usage", "main") };
  expect(pinned.sidebarFooterItems).toEqual([{ key: "usage", visible: true }]);
  expect(resolvePhoneShortcuts(arrangement, pinned).main[0]?.key).toBe("usage");
  expect(resolvePhoneShortcuts(arrangement, { ...pinned, sidebarFooterItems: [] }).main).toEqual(
    [],
  );
  const hidden = initial([
    { key: "settings", place: "hidden" },
    { key: "settings", place: "main" },
  ]);
  expect(
    resolvePhoneShortcuts(arrangement, hidden).more.filter((row) => row.key === "settings"),
  ).toHaveLength(1);
});
