import type { PluginSidebarGroup } from "@/plugins/sidebar-groups";
import {
  isBuiltinSidebarItemId,
  moveSidebarNavItem,
  resolveSidebarNavItems,
  setSidebarNavItemVisible,
  type BuiltinSidebarItemId,
  type BuiltinSidebarNavItem,
  type PluginSidebarNavItem,
  type SidebarNavItem,
  type SidebarNavPreference,
  type SidebarSection,
} from "./model";

/** The app's width classes: compact below 600pt (`useIsCompactFormFactor`), wide from there. */
export type SidebarLayout = "compact" | "wide";

/**
 * Items of one stored section that a place draws. `holds` is a type guard, so a place's items are
 * typed by its holdings and a view that draws them per item stops compiling when the table puts
 * an item there that the view has no row for.
 */
interface Holding<Held extends SidebarNavItem> {
  section: SidebarSection;
  holds: (item: SidebarNavItem) => item is Held;
  /** The user orders these items among themselves. */
  ordered: boolean;
}

type BuiltinItem<
  Section extends SidebarSection,
  Id extends BuiltinSidebarItemId<Section>,
> = BuiltinSidebarNavItem<Section> & { key: Id; id: Id };

function builtinItem<Section extends SidebarSection, Id extends BuiltinSidebarItemId<Section>>(
  section: Section,
  id: Id,
): Holding<BuiltinItem<Section, Id>> {
  return {
    section,
    holds: (item): item is BuiltinItem<Section, Id> => item.kind === "builtin" && item.id === id,
    ordered: false,
  };
}

function pluginItems(section: SidebarSection): Holding<PluginSidebarNavItem> {
  return {
    section,
    holds: (item): item is PluginSidebarNavItem => item.kind === "plugin",
    ordered: true,
  };
}

function everyItem<Section extends SidebarSection>(
  section: Section,
): Holding<SidebarNavItem<Section>> {
  return {
    section,
    holds: (item): item is SidebarNavItem<Section> =>
      item.kind === "plugin" || isBuiltinSidebarItemId(section, item.id),
    ordered: true,
  };
}

interface PlaceDefinition {
  /** Translation keys for the place's name and what it is for. */
  title: string;
  info?: string;
  holdings: readonly Holding<SidebarNavItem>[];
}

/**
 * Where each layout puts the items the user arranges, in the order the places appear. What a
 * layout always draws, such as the compact floating controls or Schedules in the compact More
 * sheet, is the layout's own frame and is not listed here. To add a place or a layout, add it
 * here.
 */
const ARRANGEMENTS = {
  compact: {
    listTop: {
      title: "settings.appearance.sidebar.listTop.title",
      info: "settings.appearance.sidebar.listTop.description",
      holdings: [builtinItem("footer", "usage")],
    },
    plugins: {
      title: "settings.appearance.sidebar.plugins.title",
      holdings: [pluginItems("header")],
    },
    more: {
      title: "settings.appearance.sidebar.more.title",
      holdings: [pluginItems("footer")],
    },
  },
  wide: {
    header: {
      title: "settings.appearance.sidebar.header.title",
      info: "settings.appearance.sidebar.header.description",
      holdings: [pluginItems("header")],
    },
    footer: {
      title: "settings.appearance.sidebar.footer.title",
      info: "settings.appearance.sidebar.footer.description",
      holdings: [everyItem("footer")],
    },
  },
} as const satisfies Record<SidebarLayout, Record<string, PlaceDefinition>>;

export interface SidebarPlaceEntry<Item extends SidebarNavItem = SidebarNavItem> {
  item: Item;
  /** Which way the user can move it. Null when the place fixes its spot or has nothing to reorder. */
  move: { up: boolean; down: boolean } | null;
}

export interface SidebarPlace<Item extends SidebarNavItem = SidebarNavItem> {
  id: string;
  title: string;
  info: string | undefined;
  /** In display order, hidden ones included. */
  entries: SidebarPlaceEntry<Item>[];
}

type HeldBy<H> = H extends Holding<infer Held> ? Held : never;
type PlaceItem<Definition> = Definition extends { holdings: readonly (infer H)[] }
  ? HeldBy<H>
  : never;

/** Each layout's places by id, each typed by the items it holds. */
export type SidebarArrangement<L extends SidebarLayout = SidebarLayout> = L extends SidebarLayout
  ? {
      [Id in keyof (typeof ARRANGEMENTS)[L]]: SidebarPlace<PlaceItem<(typeof ARRANGEMENTS)[L][Id]>>;
    }
  : never;

/** What the arrangement is made from: the user's stored lists and the plugins' items. */
export interface SidebarItemSources {
  preferences: Record<SidebarSection, readonly SidebarNavPreference[]>;
  pluginGroups: Record<SidebarSection, readonly PluginSidebarGroup[]>;
}

/** The stored lists a command rewrites. */
export type SidebarPreferenceChange = Partial<Record<SidebarSection, SidebarNavPreference[]>>;

type Sections = { [Section in SidebarSection]: SidebarNavItem<Section>[] };

function resolveSections(sources: SidebarItemSources): Sections {
  const resolve = <Section extends SidebarSection>(section: Section) =>
    resolveSidebarNavItems({
      section,
      pluginGroups: sources.pluginGroups[section],
      preferences: sources.preferences[section],
    });
  return { header: resolve("header"), footer: resolve("footer") };
}

function placeDefinitions(layout: SidebarLayout): Record<string, PlaceDefinition> {
  return ARRANGEMENTS[layout];
}

/** The user can reorder a holding's items when it is ordered and holds more than one. */
function reorderable(holding: Holding<SidebarNavItem>, held: readonly SidebarNavItem[]): boolean {
  return holding.ordered && held.length > 1;
}

function arrangePlace(id: string, definition: PlaceDefinition, sections: Sections): SidebarPlace {
  const entries = definition.holdings.flatMap((holding) => {
    const held = sections[holding.section].filter(holding.holds);
    const canMove = reorderable(holding, held);
    return held.map((item, index) => ({
      item,
      move: canMove ? { up: index > 0, down: index < held.length - 1 } : null,
    }));
  });
  return { id, title: definition.title, info: definition.info, entries };
}

export function arrangeSidebarItems<L extends SidebarLayout>(
  layout: L,
  sources: SidebarItemSources,
): SidebarArrangement<L> {
  const sections = resolveSections(sources);
  const places = Object.entries(placeDefinitions(layout)).map(
    ([id, definition]) => [id, arrangePlace(id, definition, sections)] as const,
  );
  return Object.fromEntries(places) as SidebarArrangement<L>;
}

/** The places that hold something, in display order: what Settings › Sidebar lists. */
export function sidebarPlaces(arrangement: SidebarArrangement): SidebarPlace[] {
  return Object.values<SidebarPlace>(arrangement).filter((place) => place.entries.length > 0);
}

/** The items the sidebar draws in the place, in order. */
export function shownSidebarItems<Item extends SidebarNavItem>(place: SidebarPlace<Item>): Item[] {
  return place.entries.filter((entry) => entry.item.visible).map((entry) => entry.item);
}

/** The item as one of the place's holdings reads it: its stored list, and what it is ordered with. */
function findHeldItem(
  layout: SidebarLayout,
  sections: Sections,
  placeId: string,
  key: string,
): { section: SidebarSection; holding: Holding<SidebarNavItem>; held: SidebarNavItem[] } | null {
  const definition = placeDefinitions(layout)[placeId];
  for (const holding of definition?.holdings ?? []) {
    const held = sections[holding.section].filter(holding.holds);
    if (held.some((item) => item.key === key)) {
      return { section: holding.section, holding, held };
    }
  }
  return null;
}

export function setSidebarItemVisible(input: {
  layout: SidebarLayout;
  sources: SidebarItemSources;
  placeId: string;
  key: string;
  visible: boolean;
}): SidebarPreferenceChange {
  const sections = resolveSections(input.sources);
  const found = findHeldItem(input.layout, sections, input.placeId, input.key);
  if (!found) return {};
  return {
    [found.section]: setSidebarNavItemVisible({
      items: sections[found.section],
      key: input.key,
      visible: input.visible,
      previous: input.sources.preferences[found.section],
    }),
  };
}

/**
 * Moves the item one step among the items it is ordered with in the place, so every move changes
 * what the place draws. Items the place does not order with it keep their stored positions.
 */
export function moveSidebarItem(input: {
  layout: SidebarLayout;
  sources: SidebarItemSources;
  placeId: string;
  key: string;
  direction: "up" | "down";
}): SidebarPreferenceChange {
  const sections = resolveSections(input.sources);
  const found = findHeldItem(input.layout, sections, input.placeId, input.key);
  if (!found || !reorderable(found.holding, found.held)) return {};
  return {
    [found.section]: moveSidebarNavItem({
      items: sections[found.section],
      among: found.held.map((item) => item.key),
      key: input.key,
      direction: input.direction,
      previous: input.sources.preferences[found.section],
    }),
  };
}
