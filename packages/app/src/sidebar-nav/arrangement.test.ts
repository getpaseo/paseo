import { describe, expect, expectTypeOf, it } from "vitest";
import type { PluginFooterSidebarGroup, PluginSidebarGroup } from "@/plugins/sidebar-groups";
import {
  arrangeSidebarItems,
  moveSidebarItem,
  reorderSidebarItems,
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
import { testFooterSidebarGroup, testHeaderSidebarGroup } from "./testing";

const inbox = testHeaderSidebarGroup("inbox", "inbox");
const deploys = testHeaderSidebarGroup("deploys", "deploys");
const linear = testFooterSidebarGroup("linear", "linear");
const inboxIcon = testFooterSidebarGroup("inbox", "inbox-icon", "icon");
const toolsIcon = testFooterSidebarGroup("tools", "tools-icon", "icon");
const inboxKey = pluginSidebarNavKey(inbox);
const deploysKey = pluginSidebarNavKey(deploys);
const linearKey = pluginSidebarNavKey(linear);
const inboxIconKey = pluginSidebarNavKey(inboxIcon);
const toolsIconKey = pluginSidebarNavKey(toolsIcon);

function sources(input: {
  header?: SidebarNavPreference[];
  footer?: SidebarNavPreference[];
  headerPlugins?: PluginSidebarGroup[];
  footerPlugins?: PluginFooterSidebarGroup[];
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
  it("lists no configurable places on a stock phone", () => {
    const stock = sources({});
    const arrangement = arrangeSidebarItems("compact", stock);

    expect(listed("compact", stock)).toEqual([]);
    expect(shownKeys(arrangement.plugins)).toEqual([]);
    expect(shownKeys(arrangement.more)).toEqual([]);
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
      { place: "plugins", rows: [{ key: inboxKey, move: null }] },
      { place: "more", rows: [{ key: linearKey, move: null }] },
    ]);
    expect(listed("wide", sources({}))).toEqual([
      { place: "footer", rows: [{ key: "usage", move: null }] },
    ]);
  });

  it("types each place by what it holds", () => {
    const arrangement = arrangeSidebarItems("compact", sources({}));

    expectTypeOf(shownSidebarItems(arrangement.plugins)).toEqualTypeOf<
      PluginSidebarNavItem<"header">[]
    >();
    expectTypeOf(shownSidebarItems(arrangement.more)).toEqualTypeOf<
      PluginSidebarNavItem<"footer">[]
    >();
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
        layout: "wide",
        sources: from,
        placeId: "footer",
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

  it("moves through header plugin items on wide", () => {
    const from = sources({ headerPlugins: [inbox, deploys] });

    const change = moveSidebarItem({
      layout: "wide",
      sources: from,
      placeId: "header",
      key: deploysKey,
      direction: "up",
    });

    expect(shownKeys(arrangeSidebarItems("wide", apply(from, change)).header)).toEqual([
      deploysKey,
      inboxKey,
    ]);
  });
});

describe("setSidebarItemVisible", () => {
  it("writes the stored list the place reads", () => {
    const from = sources({ footerPlugins: [linear] });

    const change = setSidebarItemVisible({
      layout: "wide",
      sources: from,
      placeId: "footer",
      key: "usage",
      visible: false,
    });

    expect(change.header).toBeUndefined();
    expect(shownKeys(arrangeSidebarItems("wide", apply(from, change)).footer)).toEqual([linearKey]);
  });
});

describe("arrangeSidebarItems on wide", () => {
  it("lists only header plugins under header and footer items under footer", () => {
    expect(
      listed("wide", sources({ headerPlugins: [inbox, deploys], footerPlugins: [linear] })),
    ).toEqual([
      {
        place: "header",
        rows: [
          { key: inboxKey, move: [false, true] },
          { key: deploysKey, move: [true, false] },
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
      sources({
        headerPlugins: [inbox, deploys],
        header: [{ key: deploysKey, visible: false }],
      }),
    );

    expect(shownKeys(arrangement.header)).toEqual([inboxKey]);
  });

  it("types each place by its section", () => {
    const arrangement = arrangeSidebarItems("wide", sources({}));

    expectTypeOf(shownSidebarItems(arrangement.header)).toEqualTypeOf<
      PluginSidebarNavItem<"header">[]
    >();
    expectTypeOf(shownSidebarItems(arrangement.footer)).toEqualTypeOf<SidebarNavItem<"footer">[]>();
  });

  it("splits footerRows and footerIcons into separate ordered holdings on wide and merges on compact", () => {
    const from = sources({ footerPlugins: [linear, inboxIcon, toolsIcon] });

    expect(listed("wide", from)).toEqual([
      {
        place: "footer",
        rows: [
          { key: "usage", move: [false, true] },
          { key: linearKey, move: [true, false] },
          { key: inboxIconKey, move: [false, true] },
          { key: toolsIconKey, move: [true, false] },
        ],
      },
    ]);

    // Reordering a footer icon only moves within footerIcons, never into footerRows.
    const movedIcon = moveSidebarItem({
      layout: "wide",
      sources: from,
      placeId: "footer",
      key: toolsIconKey,
      direction: "up",
    });
    expect(shownKeys(arrangeSidebarItems("wide", apply(from, movedIcon)).footer)).toEqual([
      "usage",
      linearKey,
      toolsIconKey,
      inboxIconKey,
    ]);

    // Attempting to move the first footer icon up does not cross into footerRows.
    const topIconUp = moveSidebarItem({
      layout: "wide",
      sources: from,
      placeId: "footer",
      key: inboxIconKey,
      direction: "up",
    });
    expect(shownKeys(arrangeSidebarItems("wide", apply(from, topIconUp)).footer)).toEqual([
      "usage",
      linearKey,
      inboxIconKey,
      toolsIconKey,
    ]);

    // Toggling visibility hides only the targeted footer icon.
    const hiddenIcon = setSidebarItemVisible({
      layout: "wide",
      sources: from,
      placeId: "footer",
      key: inboxIconKey,
      visible: false,
    });
    expect(shownKeys(arrangeSidebarItems("wide", apply(from, hiddenIcon)).footer)).toEqual([
      "usage",
      linearKey,
      toolsIconKey,
    ]);

    // Compact More sheet lists both footer rows and footer icons in one ordered place.
    expect(listed("compact", from)).toEqual([
      {
        place: "more",
        rows: [
          { key: linearKey, move: [false, true] },
          { key: inboxIconKey, move: [true, true] },
          { key: toolsIconKey, move: [true, false] },
        ],
      },
    ]);
  });
});

describe("reorderSidebarItems", () => {
  it("reorders within one holding, keeping a built-in between them in its stored slot and visibility intact", () => {
    const from = sources({
      headerPlugins: [inbox, deploys],
      header: [
        { key: inboxKey, visible: true },
        { key: "search", visible: true },
        { key: deploysKey, visible: false },
      ],
    });

    const change = reorderSidebarItems({
      layout: "compact",
      sources: from,
      placeId: "plugins",
      orderedKeys: [deploysKey, inboxKey],
    });

    expect(change.header?.slice(0, 3)).toEqual([
      { key: deploysKey, visible: false },
      { key: "search", visible: true },
      { key: inboxKey, visible: true },
    ]);
    const moved = arrangeSidebarItems("compact", apply(from, change));
    expect(moved.plugins.entries.map((entry) => entry.item.key)).toEqual([deploysKey, inboxKey]);
    expect(shownKeys(moved.plugins)).toEqual([inboxKey]);
  });

  it("preserves an unavailable plugin's stored entry and position", () => {
    const ghostKey = "plugin:ghost:ghost";
    const from = sources({
      headerPlugins: [inbox, deploys],
      header: [
        { key: inboxKey, visible: true },
        { key: ghostKey, visible: false },
        { key: deploysKey, visible: true },
      ],
    });

    const change = reorderSidebarItems({
      layout: "compact",
      sources: from,
      placeId: "plugins",
      orderedKeys: [deploysKey, inboxKey],
    });

    expect(change.header?.slice(0, 3)).toEqual([
      { key: deploysKey, visible: true },
      { key: ghostKey, visible: false },
      { key: inboxKey, visible: true },
    ]);
  });

  it("is a no-op for identity, empty, and partial orders", () => {
    const from = sources({
      headerPlugins: [inbox, deploys],
      header: [
        { key: inboxKey, visible: true },
        { key: deploysKey, visible: true },
      ],
    });

    expect(
      reorderSidebarItems({
        layout: "compact",
        sources: from,
        placeId: "plugins",
        orderedKeys: [inboxKey, deploysKey],
      }),
    ).toEqual({});
    expect(
      reorderSidebarItems({
        layout: "compact",
        sources: from,
        placeId: "plugins",
        orderedKeys: [],
      }),
    ).toEqual({});
    expect(
      reorderSidebarItems({
        layout: "compact",
        sources: from,
        placeId: "plugins",
        orderedKeys: [deploysKey],
      }),
    ).toEqual({});
  });

  it("ignores unknown and duplicate keys safely", () => {
    const from = sources({
      headerPlugins: [inbox, deploys],
      header: [
        { key: inboxKey, visible: true },
        { key: deploysKey, visible: true },
      ],
    });

    const change = reorderSidebarItems({
      layout: "compact",
      sources: from,
      placeId: "plugins",
      orderedKeys: [deploysKey, "plugin:bogus:bogus", inboxKey, deploysKey],
    });

    expect(shownKeys(arrangeSidebarItems("compact", apply(from, change)).plugins)).toEqual([
      deploysKey,
      inboxKey,
    ]);
    expect(
      reorderSidebarItems({
        layout: "compact",
        sources: from,
        placeId: "plugins",
        orderedKeys: ["plugin:bogus:bogus"],
      }),
    ).toEqual({});
  });

  it("reorders only the holding the keys belong to on wide footer", () => {
    const from = sources({ footerPlugins: [linear, inboxIcon, toolsIcon] });

    const iconsReversed = reorderSidebarItems({
      layout: "wide",
      sources: from,
      placeId: "footer",
      orderedKeys: [toolsIconKey, inboxIconKey],
    });
    expect(shownKeys(arrangeSidebarItems("wide", apply(from, iconsReversed)).footer)).toEqual([
      "usage",
      linearKey,
      toolsIconKey,
      inboxIconKey,
    ]);

    // A partial order for footerRows leaves that holding alone; the listed
    // footer-icon keys still reorder their own holding.
    const crossPartial = reorderSidebarItems({
      layout: "wide",
      sources: from,
      placeId: "footer",
      orderedKeys: [linearKey, toolsIconKey, inboxIconKey],
    });
    expect(shownKeys(arrangeSidebarItems("wide", apply(from, crossPartial)).footer)).toEqual([
      "usage",
      linearKey,
      toolsIconKey,
      inboxIconKey,
    ]);
  });

  it("keeps cross-holding keys in their own holding's slots when both holdings are listed", () => {
    const from = sources({ footerPlugins: [linear, inboxIcon, toolsIcon] });

    const change = reorderSidebarItems({
      layout: "wide",
      sources: from,
      placeId: "footer",
      orderedKeys: [toolsIconKey, linearKey, inboxIconKey, "usage"],
    });

    expect(change.footer?.map((preference) => preference.key)).toEqual([
      linearKey,
      "usage",
      toolsIconKey,
      inboxIconKey,
    ]);
  });

  it("is a no-op for a singleton or non-reorderable place", () => {
    const from = sources({ footerPlugins: [linear] });

    expect(
      reorderSidebarItems({
        layout: "compact",
        sources: from,
        placeId: "more",
        orderedKeys: [linearKey],
      }),
    ).toEqual({});
    expect(
      reorderSidebarItems({
        layout: "wide",
        sources: sources({}),
        placeId: "footer",
        orderedKeys: ["usage"],
      }),
    ).toEqual({});
  });

  it("tags each entry with its holding index so Settings can drag one holding at a time", () => {
    const wide = arrangeSidebarItems(
      "wide",
      sources({ footerPlugins: [linear, inboxIcon, toolsIcon] }),
    );
    expect(wide.footer.entries.map((entry) => entry.holdingIndex)).toEqual([0, 0, 1, 1]);

    const compact = arrangeSidebarItems(
      "compact",
      sources({ footerPlugins: [linear, inboxIcon, toolsIcon] }),
    );
    expect(compact.more.entries.map((entry) => entry.holdingIndex)).toEqual([0, 0, 0]);
  });
});
