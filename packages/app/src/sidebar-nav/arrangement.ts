import type { BuiltinSidebarItemId, SidebarNavItem, SidebarSection } from "./model";

/** The app's width classes: compact below 600pt (`useIsCompactFormFactor`), wide from there. */
export type SidebarLayout = "compact" | "wide";

/**
 * How a place shows an item it holds.
 * - `choice`: where the user's switch puts it, so the settings page lists it.
 * - `always`: it always shows here.
 * - `whenHidden`: it shows here while the user switches it off in its own place.
 */
type Shows = "choice" | "always" | "whenHidden";

interface Holding {
  section: SidebarSection;
  holds: (item: SidebarNavItem) => boolean;
  shows: Shows;
  /** The user orders these items among themselves. */
  ordered: boolean;
}

interface PlaceDefinition {
  /** Translation keys for the place's name and what it is for. */
  title: string;
  info?: string;
  holdings: readonly Holding[];
}

const anyItem = () => true;
const pluginItem = (item: SidebarNavItem) => item.kind === "plugin";
const builtinItem = (id: BuiltinSidebarItemId) => (item: SidebarNavItem) =>
  item.kind === "builtin" && item.id === id;

/**
 * Where each layout draws the sidebar's items, in the order the places appear. An item that no
 * place holds is part of the layout's shell: on compact, New workspace and Search are the floating
 * controls. To add a place or a layout, add it here.
 */
const ARRANGEMENTS = {
  compact: {
    listTop: {
      title: "settings.appearance.sidebar.listTop.title",
      info: "settings.appearance.sidebar.listTop.description",
      holdings: [
        { section: "footer", holds: builtinItem("usage"), shows: "choice", ordered: false },
      ],
    },
    plugins: {
      title: "settings.appearance.sidebar.plugins.title",
      holdings: [{ section: "header", holds: pluginItem, shows: "choice", ordered: true }],
    },
    more: {
      title: "settings.appearance.sidebar.more.title",
      holdings: [
        { section: "header", holds: builtinItem("schedules"), shows: "always", ordered: false },
        { section: "footer", holds: builtinItem("usage"), shows: "whenHidden", ordered: false },
        { section: "footer", holds: pluginItem, shows: "choice", ordered: true },
      ],
    },
  },
  wide: {
    header: {
      title: "settings.appearance.sidebar.header.title",
      info: "settings.appearance.sidebar.header.description",
      holdings: [{ section: "header", holds: anyItem, shows: "choice", ordered: true }],
    },
    footer: {
      title: "settings.appearance.sidebar.footer.title",
      info: "settings.appearance.sidebar.footer.description",
      holdings: [{ section: "footer", holds: anyItem, shows: "choice", ordered: true }],
    },
  },
} as const satisfies Record<SidebarLayout, Record<string, PlaceDefinition>>;

export interface SidebarPlaceEntry {
  item: SidebarNavItem;
  /** The stored list the item belongs to. */
  section: SidebarSection;
  /** The sidebar draws it in this place. */
  shown: boolean;
  /** The user's switch decides whether it shows here. */
  configurable: boolean;
  /**
   * Where the user can move it: among the place's items from the same holding, which the user
   * orders, so every move changes what the place draws. Null when the place fixes its spot.
   */
  move: { among: readonly string[]; up: boolean; down: boolean } | null;
}

export interface SidebarPlace {
  id: string;
  title: string;
  info: string | undefined;
  /** In display order, hidden ones included. */
  entries: SidebarPlaceEntry[];
}

/** Each layout's places by id, so a layout's own views can reach the place they draw. */
export type SidebarArrangement<L extends SidebarLayout = SidebarLayout> = L extends SidebarLayout
  ? { [Id in keyof (typeof ARRANGEMENTS)[L]]: SidebarPlace }
  : never;

export interface SidebarSections {
  header: readonly SidebarNavItem<"header">[];
  footer: readonly SidebarNavItem<"footer">[];
}

function arrangePlace(id: string, definition: PlaceDefinition, sections: SidebarSections) {
  const entries = definition.holdings.flatMap((holding) => {
    const items: readonly SidebarNavItem[] = sections[holding.section];
    const held = items.filter(holding.holds);
    const among = held.map((item) => item.key);
    return held.map((item, index) => ({
      item,
      section: holding.section,
      shown: shownIn(holding.shows, item.visible),
      configurable: holding.shows === "choice",
      move: holding.ordered ? { among, up: index > 0, down: index < held.length - 1 } : null,
    }));
  });
  return { id, title: definition.title, info: definition.info, entries };
}

function shownIn(shows: Shows, visible: boolean): boolean {
  switch (shows) {
    case "choice":
      return visible;
    case "always":
      return true;
    case "whenHidden":
      return !visible;
  }
}

export function arrangeSidebarItems<L extends SidebarLayout>(
  layout: L,
  sections: SidebarSections,
): SidebarArrangement<L> {
  const definitions: Record<string, PlaceDefinition> = ARRANGEMENTS[layout];
  const places = Object.entries(definitions).map(
    ([id, definition]) => [id, arrangePlace(id, definition, sections)] as const,
  );
  return Object.fromEntries(places) as SidebarArrangement<L>;
}

/** The arrangement's places in display order. */
export function sidebarPlaces(arrangement: SidebarArrangement): SidebarPlace[] {
  return Object.values<SidebarPlace>(arrangement);
}

/** The items the sidebar draws in the place, in order. */
export function shownSidebarItems(place: SidebarPlace): SidebarNavItem[] {
  return place.entries.filter((entry) => entry.shown).map((entry) => entry.item);
}

export function findSidebarPlaceEntry(
  arrangement: SidebarArrangement,
  placeId: string,
  key: string,
): SidebarPlaceEntry | undefined {
  const place = sidebarPlaces(arrangement).find((candidate) => candidate.id === placeId);
  return place?.entries.find((entry) => entry.item.key === key);
}
