import { describe, expect, it } from "vitest";
import type { PluginSidebarGroup } from "@/plugins/sidebar-groups";
import {
  arrangeSidebarItems,
  shownSidebarItems,
  sidebarPlaces,
  type SidebarPlace,
  type SidebarSections,
} from "./arrangement";
import {
  moveSidebarNavItem,
  pluginSidebarNavKey,
  resolveSidebarNavItems,
  type SidebarNavPreference,
} from "./model";

function group(pluginId: string, contributionId: string): PluginSidebarGroup {
  return {
    kind: "item",
    key: `${pluginId}/sidebar/${contributionId}`,
    pluginId,
    contributionId,
    title: contributionId,
    targets: [],
  };
}

const inbox = group("inbox", "inbox");
const deploys = group("deploys", "deploys");
const linear = group("linear", "linear");
const inboxKey = pluginSidebarNavKey(inbox);
const deploysKey = pluginSidebarNavKey(deploys);
const linearKey = pluginSidebarNavKey(linear);

function sections(input: {
  header?: SidebarNavPreference[];
  footer?: SidebarNavPreference[];
  headerPlugins?: PluginSidebarGroup[];
  footerPlugins?: PluginSidebarGroup[];
}): SidebarSections {
  return {
    header: resolveSidebarNavItems({
      section: "header",
      pluginGroups: input.headerPlugins ?? [],
      preferences: input.header ?? [],
    }),
    footer: resolveSidebarNavItems({
      section: "footer",
      pluginGroups: input.footerPlugins ?? [],
      preferences: input.footer ?? [],
    }),
  };
}

/** What Settings › Sidebar lists: the places with something to choose, and their rows. */
function settingsRows(places: SidebarPlace[]) {
  return places
    .map((place) => ({
      place: place.id,
      rows: place.entries
        .filter((entry) => entry.configurable)
        .map((entry) => ({
          key: entry.item.key,
          move: entry.move && [entry.move.up, entry.move.down],
        })),
    }))
    .filter((place) => place.rows.length > 0);
}

function shownKeys(place: SidebarPlace): string[] {
  return shownSidebarItems(place).map((item) => item.key);
}

describe("arrangeSidebarItems on compact", () => {
  it("lists only Usage on a stock phone, and More always shows Schedules", () => {
    const arrangement = arrangeSidebarItems(
      "compact",
      sections({ header: [{ key: "schedules", visible: false }] }),
    );

    expect(settingsRows(sidebarPlaces(arrangement))).toEqual([
      { place: "listTop", rows: [{ key: "usage", move: null }] },
    ]);
    expect(shownKeys(arrangement.listTop)).toEqual(["usage"]);
    expect(shownKeys(arrangement.plugins)).toEqual([]);
    expect(shownKeys(arrangement.more)).toEqual(["schedules"]);
  });

  it("moves Usage into More when the user switches it off", () => {
    const arrangement = arrangeSidebarItems(
      "compact",
      sections({ footer: [{ key: "usage", visible: false }] }),
    );

    expect(shownKeys(arrangement.listTop)).toEqual([]);
    expect(shownKeys(arrangement.more)).toEqual(["schedules", "usage"]);
  });

  it("lists header plugins under Plugins and footer plugins under More, ordered among themselves", () => {
    const arrangement = arrangeSidebarItems(
      "compact",
      sections({
        headerPlugins: [inbox, deploys],
        footerPlugins: [linear],
        header: [
          { key: inboxKey, visible: true },
          { key: "new-workspace", visible: true },
          { key: deploysKey, visible: false },
        ],
      }),
    );

    expect(settingsRows(sidebarPlaces(arrangement))).toEqual([
      { place: "listTop", rows: [{ key: "usage", move: null }] },
      {
        place: "plugins",
        rows: [
          { key: inboxKey, move: [false, true] },
          { key: deploysKey, move: [true, false] },
        ],
      },
      { place: "more", rows: [{ key: linearKey, move: [false, false] }] },
    ]);
    expect(shownKeys(arrangement.plugins)).toEqual([inboxKey]);
    expect(shownKeys(arrangement.more)).toEqual(["schedules", linearKey]);
  });

  it("swaps two plugin pills even when a built-in item sits between them in storage", () => {
    const stored = sections({
      headerPlugins: [inbox, deploys],
      header: [
        { key: inboxKey, visible: true },
        { key: "search", visible: true },
        { key: deploysKey, visible: true },
      ],
    });
    const entry = arrangeSidebarItems("compact", stored).plugins.entries[1];
    if (!entry?.move) throw new Error("Deploys should be ordered");

    const preferences = moveSidebarNavItem({
      items: stored.header,
      among: entry.move.among,
      key: entry.item.key,
      direction: "up",
      previous: [],
    });
    const moved = arrangeSidebarItems(
      "compact",
      sections({ headerPlugins: [inbox, deploys], header: preferences }),
    );

    expect(shownKeys(moved.plugins)).toEqual([deploysKey, inboxKey]);
  });
});

describe("arrangeSidebarItems on wide", () => {
  it("lists each stored section as it is, every item switchable and ordered", () => {
    const stored = sections({ headerPlugins: [inbox], footerPlugins: [linear] });
    const arrangement = arrangeSidebarItems("wide", stored);

    expect(settingsRows(sidebarPlaces(arrangement))).toEqual([
      {
        place: "header",
        rows: [
          { key: "new-workspace", move: [false, true] },
          { key: "search", move: [true, true] },
          { key: "schedules", move: [true, true] },
          { key: inboxKey, move: [true, false] },
        ],
      },
      {
        place: "footer",
        rows: [
          { key: "usage", move: [false, true] },
          { key: linearKey, move: [true, false] },
        ],
      },
    ]);
  });

  it("hides what the user switches off", () => {
    const arrangement = arrangeSidebarItems(
      "wide",
      sections({ header: [{ key: "schedules", visible: false }] }),
    );

    expect(shownKeys(arrangement.header)).toEqual(["new-workspace", "search"]);
  });
});
