import type { SidebarArrangement } from "./arrangement";
import type { PluginSidebarNavItem, SidebarNavPreference, SidebarSection } from "./model";

export type ShortcutDestination = "main" | "more" | "hidden";
export interface ShortcutPreference {
  key: string;
  place: ShortcutDestination;
}

type Action = "hosts" | "settings" | "usage" | "archived" | "schedules" | "plugins" | "add-project";
export type PhoneShortcut =
  | { kind: "action"; key: Action }
  | { kind: "plugin"; key: string; section: SidebarSection; item: PluginSidebarNavItem };

export type PhoneShortcuts = Record<ShortcutDestination, PhoneShortcut[]>;
export type ShortcutCommand = ShortcutDestination | "up" | "down";

interface Preferences {
  iosSidebarShortcuts: ShortcutPreference[];
  sidebarFooterItems: SidebarNavPreference[];
}

export function canHideShortcut(item: PhoneShortcut): boolean {
  // Always keep a way back into Settings. Usage has its own two-place switch.
  return item.key !== "settings" && item.key !== "usage";
}

/** Both phone sizes use the same list. Keep the plugin's source section even when it moves. */
export function resolvePhoneShortcuts(
  arrangement: SidebarArrangement<"compact">,
  preferences: Preferences,
): PhoneShortcuts {
  const available = new Map<string, PhoneShortcut>();
  const hidden = new Set<string>();
  const addAction = (key: Action) => available.set(key, { kind: "action", key });
  const addPlugin = (section: SidebarSection, item: PluginSidebarNavItem) => {
    const key = section + ":" + item.key;
    available.set(key, { kind: "plugin", key, section, item });
    if (!item.visible) hidden.add(key);
  };
  addAction("hosts");
  addAction("settings");
  addAction("usage");
  addAction("archived");
  addAction("schedules");
  addAction("plugins");
  for (const { item } of arrangement.plugins.entries) addPlugin("header", item);
  for (const { item } of arrangement.more.entries) addPlugin("footer", item);
  addAction("add-project");

  const usagePinned =
    preferences.sidebarFooterItems.find((row) => row.key === "usage")?.visible ?? false;
  const result: PhoneShortcuts = { main: [], more: [], hidden: [] };
  function placeItem(item: PhoneShortcut, place: ShortcutDestination) {
    if (item.key === "usage") place = usagePinned ? "main" : "more";
    if (place === "hidden" && !canHideShortcut(item)) place = "more";
    result[place].push(item);
  }
  for (const entry of preferences.iosSidebarShortcuts) {
    const item = available.get(entry.key);
    if (!item) continue;
    available.delete(entry.key);
    placeItem(item, entry.place);
  }
  for (const item of available.values()) placeItem(item, hidden.has(item.key) ? "hidden" : "more");
  return result;
}

export function editPhoneShortcuts(
  arrangement: SidebarArrangement<"compact">,
  current: Preferences,
  key: string,
  command: ShortcutCommand,
): Partial<Preferences> {
  const lists = resolvePhoneShortcuts(arrangement, current);
  const places: ShortcutDestination[] = ["main", "more", "hidden"];
  const from = places.find((place) => lists[place].some((row) => row.key === key));
  if (!from || from === command) return {};
  const rows = lists[from];
  const index = rows.findIndex((row) => row.key === key);
  const item = rows[index];
  if (!item || (command === "hidden" && !canHideShortcut(item))) return {};
  const change: Partial<Preferences> = {};
  if (command === "up" || command === "down") {
    const to = index + (command === "up" ? -1 : 1);
    if (to < 0 || to >= rows.length) return {};
    rows.splice(index, 1);
    rows.splice(to, 0, item);
  } else {
    rows.splice(index, 1);
    lists[command].push(item);
    if (key === "usage") {
      change.sidebarFooterItems = [
        ...current.sidebarFooterItems.filter((row) => row.key !== "usage"),
        { key: "usage", visible: command === "main" },
      ];
    }
  }
  // Leave the slots of disconnected plugins intact, including their position within each list.
  const available = new Set(places.flatMap((place) => lists[place].map((row) => row.key)));
  const seen = new Set<string>();
  const next: ShortcutPreference[] = [];
  for (const place of places) {
    const remaining = lists[place].map((row) => row.key);
    for (const entry of current.iosSidebarShortcuts) {
      if (entry.place !== place || seen.has(entry.key)) continue;
      seen.add(entry.key);
      if (!available.has(entry.key)) next.push(entry);
      else {
        const replacement = remaining.shift();
        if (replacement) next.push({ key: replacement, place });
      }
    }
    for (const pending of remaining) next.push({ key: pending, place });
  }
  return { ...change, iosSidebarShortcuts: next };
}
