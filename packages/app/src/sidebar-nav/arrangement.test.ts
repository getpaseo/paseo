import { describe, expect, expectTypeOf, it } from "vitest";
import type { PluginSidebarGroup } from "@/plugins/sidebar-groups";
import {
  arrangeSidebarItems,
  moveSidebarItem,
  setSidebarItemVisible,
  shownSidebarItems,
  sidebarPlaces,
  type SidebarItemSources,
  type SidebarLayout,
  type SidebarPlace,
} from "./arrangement";
import {
  pluginSidebarNavKey,
  type PluginSidebarNavItem,
  type SidebarNavItem,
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

function sources(input: {
  header?: SidebarNavPreference[];
  footer?: SidebarNavPreference[];
  headerPlugins?: PluginSidebarGroup[];
  footerPlugins?: PluginSidebarGroup[];
}): SidebarItemSources {
  return {
    preferences: { header: input.header ?? [], footer: input.footer ?? [] },
    pluginGroups: { header: input.headerPlugins ?? [], footer: input.footerPlugins ?? [] },
  };
}

/** What Settings › Sidebar lists: each place with its rows and their arrows. */
function listed(layout: SidebarLayout, from: SidebarItemSources) {
  return sidebarPlaces(arrangeSidebarItems(layout, from)).map((place) => ({
    place: place.id,
    rows: place.entries.map((entry) => ({
      key: entry.item.key,
      move: entry.move && [entry.move.up, entry.move.down],
    })),
  }));
}

function shownKeys(place: SidebarPlace): string[] {
  return shownSidebarItems(place).map((item) => item.key);
}

/** Applies a command's change to the sources, the way the settings store does. */
function apply(
  from: SidebarItemSources,
  change: Partial<SidebarItemSources["preferences"]>,
): SidebarItemSources {
  return { ...from, preferences: { ...from.preferences, ...change } };
}

describe("arrangeSidebarItems on compact", () => {
  it("lists only Usage on a stock phone", () => {
    const stock = sources({});
    const arrangement = arrangeSidebarItems("compact", stock);

    expect(listed("compact", stock)).toEqual([
      { place: "listTop", rows: [{ key: "usage", move: null }] },
    ]);
    expect(shownKeys(arrangement.listTop)).toEqual(["usage"]);
  });

  it("keeps Usage listed under Top of list when the user switches it off", () => {
    const off = sources({ footer: [{ key: "usage", visible: false }] });
    const arrangement = arrangeSidebarItems("compact", off);

    expect(listed("compact", off)).toEqual([
      { place: "listTop", rows: [{ key: "usage", move: null }] },
    ]);
    expect(shownKeys(arrangement.listTop)).toEqual([]);
  });

  it("lists header plugins under Plugins and footer plugins under More, ordered among themselves", () => {
    const from = sources({
      headerPlugins: [inbox, deploys],
      footerPlugins: [linear],
      header: [
        { key: inboxKey, visible: true },
        { key: "new-workspace", visible: true },
        { key: deploysKey, visible: false },
      ],
    });
    const arrangement = arrangeSidebarItems("compact", from);

    expect(listed("compact", from)).toEqual([
      { place: "listTop", rows: [{ key: "usage", move: null }] },
      {
        place: "plugins",
        rows: [
          { key: inboxKey, move: [false, true] },
          { key: deploysKey, move: [true, false] },
        ],
      },
      { place: "more", rows: [{ key: linearKey, move: null }] },
    ]);
    expect(shownKeys(arrangement.plugins)).toEqual([inboxKey]);
    expect(shownKeys(arrangement.more)).toEqual([linearKey]);
  });

  it("gives no arrows to a place with nothing to reorder", () => {
    const from = sources({ headerPlugins: [inbox], footerPlugins: [linear] });

    expect(listed("compact", from)).toEqual([
      { place: "listTop", rows: [{ key: "usage", move: null }] },
      { place: "plugins", rows: [{ key: inboxKey, move: null }] },
      { place: "more", rows: [{ key: linearKey, move: null }] },
    ]);
    expect(listed("wide", sources({}))[1]).toEqual({
      place: "footer",
      rows: [{ key: "usage", move: null }],
    });
  });

  it("types each place by what it holds", () => {
    const arrangement = arrangeSidebarItems("compact", sources({}));

    expectTypeOf(shownSidebarItems(arrangement.listTop)[0]!.id).toEqualTypeOf<"usage">();
    expectTypeOf(shownSidebarItems(arrangement.plugins)).toEqualTypeOf<PluginSidebarNavItem[]>();
    expectTypeOf(shownSidebarItems(arrangement.more)).toEqualTypeOf<PluginSidebarNavItem[]>();
  });
});

describe("moveSidebarItem", () => {
  it("swaps two plugin pills even when a built-in item sits between them in storage", () => {
    const from = sources({
      headerPlugins: [inbox, deploys],
      header: [
        { key: inboxKey, visible: true },
        { key: "search", visible: true },
        { key: deploysKey, visible: true },
      ],
    });

    const change = moveSidebarItem({
      layout: "compact",
      sources: from,
      placeId: "plugins",
      key: deploysKey,
      direction: "up",
    });
    const moved = arrangeSidebarItems("compact", apply(from, change));

    expect(shownKeys(moved.plugins)).toEqual([deploysKey, inboxKey]);
    expect(change.header?.slice(0, 3).map((preference) => preference.key)).toEqual([
      deploysKey,
      "search",
      inboxKey,
    ]);
  });

  it("leaves a place's fixed item where it is", () => {
    const from = sources({});

    expect(
      moveSidebarItem({
        layout: "compact",
        sources: from,
        placeId: "listTop",
        key: "usage",
        direction: "down",
      }),
    ).toEqual({});
  });

  it("leaves an item alone when its place has nothing to reorder", () => {
    expect(
      moveSidebarItem({
        layout: "compact",
        sources: sources({ footerPlugins: [linear] }),
        placeId: "more",
        key: linearKey,
        direction: "up",
      }),
    ).toEqual({});
  });

  it("moves through every header item on wide", () => {
    const from = sources({ headerPlugins: [inbox] });

    const change = moveSidebarItem({
      layout: "wide",
      sources: from,
      placeId: "header",
      key: "schedules",
      direction: "up",
    });

    expect(shownKeys(arrangeSidebarItems("wide", apply(from, change)).header)).toEqual([
      "new-workspace",
      "schedules",
      "search",
      inboxKey,
    ]);
  });
});

describe("setSidebarItemVisible", () => {
  it("writes the stored list the place reads", () => {
    const from = sources({ footerPlugins: [linear] });

    const change = setSidebarItemVisible({
      layout: "compact",
      sources: from,
      placeId: "listTop",
      key: "usage",
      visible: false,
    });

    expect(change.header).toBeUndefined();
    expect(shownKeys(arrangeSidebarItems("compact", apply(from, change)).listTop)).toEqual([]);
    expect(shownKeys(arrangeSidebarItems("wide", apply(from, change)).footer)).toEqual([linearKey]);
  });
});

describe("arrangeSidebarItems on wide", () => {
  it("lists each stored section as it is, every item switchable and ordered", () => {
    expect(listed("wide", sources({ headerPlugins: [inbox], footerPlugins: [linear] }))).toEqual([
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
      sources({ header: [{ key: "schedules", visible: false }] }),
    );

    expect(shownKeys(arrangement.header)).toEqual(["new-workspace", "search"]);
  });

  it("types each place by its section", () => {
    const arrangement = arrangeSidebarItems("wide", sources({}));

    expectTypeOf(shownSidebarItems(arrangement.header)).toEqualTypeOf<SidebarNavItem<"header">[]>();
    expectTypeOf(shownSidebarItems(arrangement.footer)).toEqualTypeOf<SidebarNavItem<"footer">[]>();
  });
});
