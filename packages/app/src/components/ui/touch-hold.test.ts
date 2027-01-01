import { describe, expect, it } from "vitest";
import { createTouchHolds } from "./touch-hold";

function createItem() {
  const holds = createTouchHolds();
  const events: string[] = [];
  return {
    events,
    hold: () => holds.begin(() => void events.push("menu opened")),
    openMenu: () => holds.openMenu(() => void events.push("menu closed")),
  };
}

describe("createTouchHolds", () => {
  it("opens the menu of a held item, then closes it when the drag starts", () => {
    const item = createItem();
    const hold = item.hold();
    expect(item.openMenu()).toBe(true);
    hold.startDrag();
    expect(item.events).toEqual(["menu opened", "menu closed"]);
  });

  it("refuses the menu once the item is dragging, and allows it again after release", () => {
    const item = createItem();
    const hold = item.hold();
    hold.startDrag();
    expect(item.openMenu()).toBe(false);
    hold.end();
    expect(item.openMenu()).toBe(true);
    expect(item.events).toEqual([]);
  });

  it("leaves an open menu open when the finger lifts without dragging", () => {
    const item = createItem();
    const hold = item.hold();
    item.openMenu();
    hold.end();
    expect(item.events).toEqual(["menu opened"]);
  });

  it("opens the menu outside a hold, such as from a right click", () => {
    const item = createItem();
    expect(item.openMenu()).toBe(true);
    expect(item.events).toEqual([]);
  });

  it("keeps a newer hold when an older one ends late", () => {
    const item = createItem();
    const older = item.hold();
    const newer = item.hold();
    newer.startDrag();
    older.end();
    expect(item.openMenu()).toBe(false);
  });
});
