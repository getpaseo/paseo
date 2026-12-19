import type { LucideIcon } from "lucide-react-native";
import CalendarClock from "lucide-react-native/icons/calendar-clock";
import CircleGauge from "lucide-react-native/icons/circle-gauge";
import Plus from "lucide-react-native/icons/plus";
import Search from "lucide-react-native/icons/search";
import type { PluginFooterSidebarGroup, PluginSidebarGroup } from "@/plugins/sidebar-groups";
import type { PluginSidebarSection } from "@/plugins/types";

export type SidebarSection = PluginSidebarSection;

/**
 * Each section's built-in items in their default order. The footer's bottom line
 * (Add project and the Hosts, Help and support, Settings icons) is fixed.
 */
export const BUILTIN_SIDEBAR_ITEM_IDS = {
  header: ["new-workspace", "search", "schedules"],
  footer: ["usage"],
} as const satisfies Record<SidebarSection, readonly string[]>;

export type BuiltinSidebarItemId<Section extends SidebarSection = SidebarSection> =
  (typeof BUILTIN_SIDEBAR_ITEM_IDS)[Section][number];

/** Persisted shape. Array order is the display order. */
export interface SidebarNavPreference {
  key: string;
  visible: boolean;
}

export interface BuiltinSidebarNavItem<Section extends SidebarSection = SidebarSection> {
  kind: "builtin";
  key: BuiltinSidebarItemId<Section>;
  id: BuiltinSidebarItemId<Section>;
  visible: boolean;
}

export interface SectionPluginGroups {
  header: PluginSidebarGroup;
  footer: PluginFooterSidebarGroup;
}

export type SectionPluginGroup<Section extends SidebarSection = SidebarSection> =
  SectionPluginGroups[Section];

export interface PluginSidebarNavItem<Section extends SidebarSection = SidebarSection> {
  kind: "plugin";
  key: string;
  group: SectionPluginGroup<Section>;
  visible: boolean;
}

export type SidebarNavItem<Section extends SidebarSection = SidebarSection> =
  | BuiltinSidebarNavItem<Section>
  | PluginSidebarNavItem<Section>;

const BUILTIN_LABEL_KEYS: Record<BuiltinSidebarItemId, string> = {
  "new-workspace": "sidebar.actions.newWorkspace",
  search: "sidebar.sections.search",
  schedules: "sidebar.sections.schedules",
  usage: "sidebar.footer.usage",
};

export function builtinSidebarNavLabelKey(id: BuiltinSidebarItemId): string {
  return BUILTIN_LABEL_KEYS[id];
}

/** Each built-in's icon, wherever the item is drawn or named: the sidebar, More, and Settings. */
const BUILTIN_ICONS: Record<BuiltinSidebarItemId, LucideIcon> = {
  "new-workspace": Plus,
  search: Search,
  schedules: CalendarClock,
  usage: CircleGauge,
};

export function builtinSidebarNavIcon(id: BuiltinSidebarItemId): LucideIcon {
  return BUILTIN_ICONS[id];
}

/**
 * Action ids whose shortcut badge the builtins show, for the builtins that have one.
 * Both the sidebar row and the Appearance settings row read the badge from here so the
 * two never disagree about which shortcut belongs to which item.
 */
const BUILTIN_SHORTCUT_ACTIONS: Record<BuiltinSidebarItemId, string | null> = {
  "new-workspace": "paseo/workspace.new",
  search: "paseo/command-center.toggle",
  schedules: null,
  usage: null,
};

export function builtinSidebarNavShortcutAction(id: BuiltinSidebarItemId): string | null {
  return BUILTIN_SHORTCUT_ACTIONS[id];
}

function builtinVisibleByDefault(_id: BuiltinSidebarItemId): boolean {
  return true;
}

export function pluginSidebarNavKey(
  group: Pick<PluginSidebarGroup, "pluginId" | "contributionId">,
): string {
  return `plugin:${group.pluginId}:${group.contributionId}`;
}

export function isBuiltinSidebarItemId<Section extends SidebarSection>(
  section: Section,
  key: string,
): key is BuiltinSidebarItemId<Section> {
  const ids: readonly string[] = BUILTIN_SIDEBAR_ITEM_IDS[section];
  return ids.includes(key);
}

export function resolveSidebarNavItems<Section extends SidebarSection>(input: {
  section: Section;
  pluginGroups: readonly SectionPluginGroup<Section>[];
  preferences: readonly SidebarNavPreference[];
}): SidebarNavItem<Section>[] {
  const builtinIds: readonly BuiltinSidebarItemId<Section>[] =
    BUILTIN_SIDEBAR_ITEM_IDS[input.section];
  const groupsByKey = new Map<string, SectionPluginGroup<Section>>(
    input.pluginGroups.map((group) => [pluginSidebarNavKey(group), group] as const),
  );
  const items: SidebarNavItem<Section>[] = [];
  const placed = new Set<string>();

  for (const preference of input.preferences) {
    if (placed.has(preference.key)) continue;
    const group = groupsByKey.get(preference.key);
    if (group) {
      placed.add(preference.key);
      items.push({ kind: "plugin", key: preference.key, group, visible: preference.visible });
    } else if (isBuiltinSidebarItemId(input.section, preference.key)) {
      placed.add(preference.key);
      items.push({
        kind: "builtin",
        key: preference.key,
        id: preference.key,
        visible: preference.visible,
      });
    }
  }

  for (const id of builtinIds) {
    if (placed.has(id)) continue;
    items.push({
      kind: "builtin",
      key: id,
      id,
      visible: builtinVisibleByDefault(id),
    });
  }
  for (const [key, group] of groupsByKey) {
    if (placed.has(key)) continue;
    items.push({ kind: "plugin", key, group, visible: true });
  }
  return items;
}

/**
 * Resolved items lead; entries for keys that are not currently available (a plugin that is
 * disconnected right now) follow so an unrelated edit does not erase them.
 */
function toPreferences(
  items: readonly SidebarNavItem[],
  previous: readonly SidebarNavPreference[],
): SidebarNavPreference[] {
  const remaining = items.map(({ key, visible }) => ({ key, visible }));
  const availableKeys = new Set(remaining.map((preference) => preference.key));
  const preferences: SidebarNavPreference[] = [];
  const seenPrevious = new Set<string>();

  for (const preference of previous) {
    if (seenPrevious.has(preference.key)) continue;
    seenPrevious.add(preference.key);

    if (availableKeys.has(preference.key)) {
      const next = remaining.shift();
      if (next) preferences.push(next);
      continue;
    }

    preferences.push({ key: preference.key, visible: preference.visible });
  }

  preferences.push(...remaining);
  return preferences;
}

export function setSidebarNavItemVisible(input: {
  items: readonly SidebarNavItem[];
  key: string;
  visible: boolean;
  previous: readonly SidebarNavPreference[];
}): SidebarNavPreference[] {
  const items = input.items.map((item) =>
    item.key === input.key ? { ...item, visible: input.visible } : item,
  );
  return toPreferences(items, input.previous);
}

/**
 * Swaps the item with its neighbour among `among`, the keys it is ordered with where it is drawn.
 * Items outside `among` keep their positions, so a move is always visible where the item shows.
 */
export function moveSidebarNavItem(input: {
  items: readonly SidebarNavItem[];
  among: readonly string[];
  key: string;
  direction: "up" | "down";
  previous: readonly SidebarNavPreference[];
}): SidebarNavPreference[] {
  const at = input.among.indexOf(input.key);
  const neighbourKey =
    at === -1 ? undefined : input.among[input.direction === "up" ? at - 1 : at + 1];
  const moved = input.items.find((item) => item.key === input.key);
  const neighbour = input.items.find((item) => item.key === neighbourKey);
  if (!moved || !neighbour) {
    return toPreferences(input.items, input.previous);
  }
  const items = input.items.map((item) => {
    if (item.key === moved.key) return neighbour;
    if (item.key === neighbour.key) return moved;
    return item;
  });
  return toPreferences(items, input.previous);
}

/**
 * Reorders the items named by `among` into `orderedKeys` order. Items outside `among` keep
 * their positions, so a built-in between two reordered items keeps its stored slot. Unknown
 * and duplicate keys are ignored; an order that does not cover every `among` item present in
 * `items` is partial and leaves the order alone, so a reorder never drops a key.
 */
export function reorderSidebarNavItems(input: {
  items: readonly SidebarNavItem[];
  among: readonly string[];
  orderedKeys: readonly string[];
  previous: readonly SidebarNavPreference[];
}): SidebarNavPreference[] {
  const byKey = new Map(input.items.map((item) => [item.key, item] as const));
  const amongSet = new Set(input.among);
  const present = input.among.filter((key) => byKey.has(key));
  const requested: string[] = [];
  const seen = new Set<string>();
  for (const key of input.orderedKeys) {
    if (!amongSet.has(key) || !byKey.has(key) || seen.has(key)) continue;
    seen.add(key);
    requested.push(key);
  }
  if (requested.length !== present.length) {
    return toPreferences(input.items, input.previous);
  }
  const queue = requested.map((key) => byKey.get(key) as SidebarNavItem);
  let next = 0;
  const items = input.items.map((item) =>
    amongSet.has(item.key) ? (queue[next++] as SidebarNavItem) : item,
  );
  return toPreferences(items, input.previous);
}
