import { describe, expect, it } from "vitest";
import { MessageFindSurfaces, type FindSurface } from "./message-surfaces";

/** A surface as a renderer drives it: it reads its props and answers with what it drew. */
function draw(find: MessageFindSurfaces, top: number, messageId = "message") {
  const surface = find.createSurface({ messageId, rowId: "row", offset: () => top });
  const detach = surface.attach();
  const report = (count: number, rect?: { top: number; height: number }) => {
    const props = surface.getProps();
    props.onFindResult?.({
      query: props.findQuery ?? "",
      count,
      ...(props.findActiveIndex! >= 0 ? { activeIndex: props.findActiveIndex } : {}),
      ...(rect ? { activeRect: rect } : {}),
    });
  };
  return { surface, detach, report };
}

function indexes(...surfaces: FindSurface[]) {
  return surfaces.map((surface) => surface.getProps().findActiveIndex);
}

describe("MessageFindSurfaces", () => {
  it("counts a message only once its row and every surface in it have reported", () => {
    const find = new MessageFindSurfaces();
    find.show("message", "target", null);
    const first = draw(find, 0);
    const second = draw(find, 40);
    first.report(2);
    second.report(3);
    expect(find.count("message")).toBeNull();
    const unmount = find.mountRow("message");
    expect(find.count("message")).toBe(5);
    unmount();
    expect(find.count("message")).toBeNull();
  });

  it("counts a mounted row with no surfaces as no matches", () => {
    const find = new MessageFindSurfaces();
    find.show("message", "target", null);
    find.mountRow("message");
    expect(find.count("message")).toBe(0);
  });

  it("activates one occurrence in the surface that draws it, in screen order", () => {
    const find = new MessageFindSurfaces();
    find.mountRow("message");
    find.show("message", "target", null);
    // Registered bottom first: a code fence splitting a streaming view can do this.
    const lower = draw(find, 90);
    const upper = draw(find, 10);
    lower.report(2);
    upper.report(2);
    expect(indexes(upper.surface, lower.surface)).toEqual([-1, -1]);

    find.show("message", "target", 1);
    expect(indexes(upper.surface, lower.surface)).toEqual([1, -1]);
    find.show("message", "target", 3);
    expect(indexes(upper.surface, lower.surface)).toEqual([-1, 1]);
  });

  it("places the active occurrence relative to the message row", () => {
    const find = new MessageFindSurfaces();
    find.mountRow("message");
    find.show("message", "target", null);
    const upper = draw(find, 0);
    const lower = draw(find, 120);
    upper.report(1);
    lower.report(1);
    find.show("message", "target", 1);
    expect(find.active()).toBeNull();
    lower.report(1, { top: 36, height: 18 });
    expect(find.active()).toEqual({ region: { rowId: "row", top: 156, height: 18 } });
  });

  it("reports a drawn occurrence the renderer could not place without a region", () => {
    const find = new MessageFindSurfaces();
    find.mountRow("message");
    find.show("message", "target", 0);
    const only = draw(find, 0);
    // The first report counts; the surface then reports again with the highlight it was handed.
    only.report(1);
    only.report(1);
    expect(find.active()).toEqual({ region: null });
  });

  it("ignores reports for a query or an occurrence it has moved on from", () => {
    const find = new MessageFindSurfaces();
    find.mountRow("message");
    find.show("message", "target", null);
    const only = draw(find, 0);
    const stale = only.surface.getProps();

    find.show("message", "targets", null);
    stale.onFindResult?.({ query: "target", count: 9 });
    expect(find.count("message")).toBeNull();

    only.report(3);
    find.show("message", "targets", 2);
    only.surface.getProps().onFindResult?.({
      query: "targets",
      count: 3,
      activeIndex: 0,
      activeRect: { top: 1, height: 18 },
    });
    expect(find.active()).toBeNull();
    expect(find.count("message")).toBe(3);
  });

  it("moves the highlight when streaming adds matches above it", () => {
    const find = new MessageFindSurfaces();
    find.mountRow("message");
    find.show("message", "target", null);
    const upper = draw(find, 0);
    const lower = draw(find, 80);
    upper.report(1);
    lower.report(2);
    find.show("message", "target", 1);
    expect(indexes(upper.surface, lower.surface)).toEqual([-1, 0]);

    let changes = 0;
    lower.surface.subscribe(() => changes++);
    upper.report(2);
    expect(find.count("message")).toBe(4);
    expect(indexes(upper.surface, lower.surface)).toEqual([1, -1]);
    expect(changes).toBe(1);
  });

  it("forgets a surface that leaves", () => {
    const find = new MessageFindSurfaces();
    find.mountRow("message");
    find.show("message", "target", null);
    const upper = draw(find, 0);
    const lower = draw(find, 80);
    upper.report(1);
    lower.report(2);
    find.show("message", "target", 0);
    upper.detach();
    expect(find.count("message")).toBe(2);
    expect(indexes(lower.surface)).toEqual([0]);
  });

  it("gives no find props to surfaces of other messages", () => {
    const find = new MessageFindSurfaces();
    find.show("message", "target", null);
    expect(draw(find, 0, "other").surface.getProps()).toEqual({});
  });

  it("drops the highlight on clear and keeps what renderers already counted", () => {
    const find = new MessageFindSurfaces();
    find.mountRow("message");
    find.show("message", "target", null);
    const only = draw(find, 0);
    only.report(1);
    find.show("message", "target", 0);
    only.report(1, { top: 4, height: 18 });

    // Stepping within one match clears and shows the same occurrence in one React batch, so the
    // renderer sees no change and reports nothing again.
    find.clear();
    expect(indexes(only.surface)).toEqual([-1]);
    expect(find.active()).toBeNull();
    find.show("message", "target", 0);
    expect(find.count("message")).toBe(1);
    expect(find.active()).toEqual({ region: { rowId: "row", top: 4, height: 18 } });
  });
});
