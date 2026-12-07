import { describe, expect, it } from "vitest";
import {
  beginExplorerSidebarResize,
  finishExplorerSidebarResize,
  reconcileExplorerSidebarResize,
  resolveExplorerSidebarDockSizes,
  resolveExplorerSidebarFrameWidth,
  resolveExplorerSidebarWidth,
  type ExplorerSidebarResize,
} from "@/components/explorer-sidebar-layout";

describe("Explorer sidebar layout", () => {
  it("keeps the sidebar width fixed when the workspace body changes size", () => {
    const narrow = resolveExplorerSidebarDockSizes({ requestedWidth: 320, containerWidth: 1200 });
    const wide = resolveExplorerSidebarDockSizes({ requestedWidth: 320, containerWidth: 1520 });

    expect(narrow[1] * 1200).toBeCloseTo(320);
    expect(wide[1] * 1520).toBeCloseTo(320);
  });

  it("has no fixed maximum while preserving room for the workspace body", () => {
    expect(resolveExplorerSidebarWidth({ requestedWidth: 100, containerWidth: 1200 })).toBe(240);
    expect(resolveExplorerSidebarWidth({ requestedWidth: 900, containerWidth: 1600 })).toBe(900);
    expect(resolveExplorerSidebarWidth({ requestedWidth: 900, containerWidth: 1200 })).toBe(800);
    expect(resolveExplorerSidebarWidth({ requestedWidth: 600, containerWidth: 750 })).toBe(350);
  });

  it.each([
    { containerWidth: 600, explorerWidth: 240, bodyWidth: 360 },
    { containerWidth: 639, explorerWidth: 240, bodyWidth: 399 },
    { containerWidth: 640, explorerWidth: 240, bodyWidth: 400 },
    { containerWidth: 720, explorerWidth: 320, bodyWidth: 400 },
  ])(
    "keeps the Explorer floor in a $containerWidth dp shell",
    ({ containerWidth, explorerWidth, bodyWidth }) => {
      expect(resolveExplorerSidebarWidth({ containerWidth })).toBe(explorerWidth);
      const [body, explorer] = resolveExplorerSidebarDockSizes({ containerWidth });
      expect(body * containerWidth).toBeCloseTo(bodyWidth);
      expect(explorer * containerWidth).toBeCloseTo(explorerWidth);
    },
  );

  it("applies panel minWidth as a non-destructive floor capped by workspace body minimum", () => {
    // Widens default 320px to 480px
    expect(resolveExplorerSidebarWidth({ containerWidth: 1200, minWidth: 480 })).toBe(480);
    expect(
      resolveExplorerSidebarWidth({ requestedWidth: 320, containerWidth: 1200, minWidth: 480 }),
    ).toBe(480);
    // Preserves wider user-saved width
    expect(
      resolveExplorerSidebarWidth({ requestedWidth: 560, containerWidth: 1200, minWidth: 480 }),
    ).toBe(560);
    // Caps at containerWidth - MIN_WORKSPACE_BODY_WIDTH on narrow windows
    expect(
      resolveExplorerSidebarWidth({ requestedWidth: 320, containerWidth: 750, minWidth: 480 }),
    ).toBe(350);
    expect(
      resolveExplorerSidebarWidth({ requestedWidth: 320, containerWidth: 500, minWidth: 480 }),
    ).toBe(240);
    // Omitted or <= 240 leaves behavior identical
    expect(
      resolveExplorerSidebarWidth({
        requestedWidth: 320,
        containerWidth: 1200,
        minWidth: undefined,
      }),
    ).toBe(320);
    expect(
      resolveExplorerSidebarWidth({ requestedWidth: 320, containerWidth: 1200, minWidth: 200 }),
    ).toBe(320);
    expect(
      resolveExplorerSidebarWidth({ requestedWidth: 100, containerWidth: 1200, minWidth: 240 }),
    ).toBe(240);
    // Dock sizes honor minWidth
    const dockSizes = resolveExplorerSidebarDockSizes({ containerWidth: 1200, minWidth: 480 });
    expect(dockSizes[1] * 1200).toBeCloseTo(480);
    expect(dockSizes[0] * 1200).toBeCloseTo(720);
  });

  describe("native resize ownership", () => {
    const allocation = {
      width: 320,
      containerWidth: 1200,
      overlay: false,
      resizeEnabled: true,
    };
    const dragging: ExplorerSidebarResize = {
      sourceWidths: [allocation.width],
      restoreWidth: allocation.width,
      containerWidth: allocation.containerWidth,
      pendingWidth: null,
    };

    it.each([false, true])(
      "keeps a second drag through the previous release acknowledgement (released=%s)",
      (releaseSecond) => {
        const first = finishExplorerSidebarResize(dragging, 480, true);
        const second = beginExplorerSidebarResize(first, allocation);
        const current = releaseSecond ? finishExplorerSidebarResize(second, 600, true) : second;
        const acknowledged = reconcileExplorerSidebarResize(current, { ...allocation, width: 480 });
        expect(
          resolveExplorerSidebarFrameWidth({
            ...allocation,
            width: 480,
            resize: acknowledged,
            resizeWidth: 600,
          }),
        ).toBe(600);
        const released = finishExplorerSidebarResize(acknowledged, 600, true);
        expect(released?.pendingWidth).toBe(600);
        expect(reconcileExplorerSidebarResize(released, { ...allocation, width: 600 })).toBeNull();
      },
    );

    it("keeps a return to the minimum while an earlier wider release is acknowledged", () => {
      const initial = { ...allocation, width: 240 };
      const wider = finishExplorerSidebarResize(
        beginExplorerSidebarResize(null, initial),
        540,
        true,
      );
      const returned = finishExplorerSidebarResize(
        beginExplorerSidebarResize(wider, initial),
        240,
        true,
      );
      const awaiting = reconcileExplorerSidebarResize(returned, initial);
      const intermediate = reconcileExplorerSidebarResize(awaiting, { ...initial, width: 540 });
      expect(
        resolveExplorerSidebarFrameWidth({
          ...initial,
          width: 540,
          resize: intermediate,
          resizeWidth: 240,
        }),
      ).toBe(240);
      expect(reconcileExplorerSidebarResize(intermediate, initial)).toBeNull();
    });

    it("cancels back to the latest release when earlier widths repeat", () => {
      const first = finishExplorerSidebarResize(dragging, 480, true);
      const second = finishExplorerSidebarResize(
        beginExplorerSidebarResize(first, allocation),
        600,
        true,
      );
      const third = finishExplorerSidebarResize(
        beginExplorerSidebarResize(second, allocation),
        480,
        true,
      );
      const fourth = beginExplorerSidebarResize(third, allocation);
      const canceled = finishExplorerSidebarResize(fourth, 700, false);
      expect(
        resolveExplorerSidebarFrameWidth({ ...allocation, resize: canceled, resizeWidth: 700 }),
      ).toBe(480);
    });

    it("cancels a newer gesture back to its last released width", () => {
      const first = finishExplorerSidebarResize(dragging, 480, true);
      const second = beginExplorerSidebarResize(first, allocation);
      const canceled = finishExplorerSidebarResize(second, 600, false);
      expect(
        resolveExplorerSidebarFrameWidth({ ...allocation, resize: canceled, resizeWidth: 600 }),
      ).toBe(480);
      expect(reconcileExplorerSidebarResize(canceled, { ...allocation, width: 480 })).toBeNull();
    });

    it("keeps the drag width after release while the JS commit still has the old prop", () => {
      expect(
        resolveExplorerSidebarFrameWidth({ ...allocation, resize: dragging, resizeWidth: 480 }),
      ).toBe(480);

      const released = finishExplorerSidebarResize(dragging, 480, true);
      expect(reconcileExplorerSidebarResize(released, allocation)).toBe(released);
      expect(
        resolveExplorerSidebarFrameWidth({ ...allocation, resize: released, resizeWidth: 480 }),
      ).toBe(480);
      expect(
        resolveExplorerSidebarFrameWidth({ ...allocation, resize: released, resizeWidth: 320 }),
      ).toBe(480);
    });

    it("acknowledges the committed width and immediately follows subsequent props", () => {
      const released = finishExplorerSidebarResize(dragging, 480, true);
      const acknowledgedAllocation = { ...allocation, width: 480 };
      expect(
        resolveExplorerSidebarFrameWidth({
          ...acknowledgedAllocation,
          resize: released,
          resizeWidth: 480,
        }),
      ).toBe(480);
      const acknowledged = reconcileExplorerSidebarResize(released, acknowledgedAllocation);
      expect(acknowledged).toBeNull();
      expect(
        resolveExplorerSidebarFrameWidth({
          ...allocation,
          width: 360,
          resize: acknowledged,
          resizeWidth: 480,
        }),
      ).toBe(360);
    });

    it.each([
      { name: "a new width prop", next: { ...allocation, width: 360 }, expected: 360 },
      {
        name: "a window allocation with an unchanged width prop",
        next: { ...allocation, containerWidth: 900 },
        expected: 320,
      },
      {
        name: "a window allocation that clamps the width prop",
        next: { ...allocation, width: 540, containerWidth: 900 },
        expected: 540,
      },
      { name: "overlay presentation", next: { ...allocation, overlay: true }, expected: 1200 },
      { name: "an inactive dock", next: { ...allocation, resizeEnabled: false }, expected: 320 },
    ])(
      "yields synchronously to $name and does not resurrect the old handoff",
      ({ next, expected }) => {
        const released = finishExplorerSidebarResize(dragging, 600, true);
        expect(
          resolveExplorerSidebarFrameWidth({ ...next, resize: released, resizeWidth: 600 }),
        ).toBe(expected);
        const interrupted = reconcileExplorerSidebarResize(released, next);
        expect(interrupted).toBeNull();
        expect(
          resolveExplorerSidebarFrameWidth({
            ...allocation,
            resize: interrupted,
            resizeWidth: 600,
          }),
        ).toBe(320);
      },
    );

    it("restores canonical intent when a drag is canceled", () => {
      const canceled = finishExplorerSidebarResize(dragging, 480, false);
      expect(canceled).toBeNull();
      expect(
        resolveExplorerSidebarFrameWidth({ ...allocation, resize: canceled, resizeWidth: 480 }),
      ).toBe(320);
    });

    it("cannot finish an interrupted drag over a newer allocation", () => {
      const next = { ...allocation, width: 360, containerWidth: 1000 };
      const interrupted = reconcileExplorerSidebarResize(dragging, next);
      const released = finishExplorerSidebarResize(interrupted, 480, true);
      expect(released).toBeNull();
      expect(
        resolveExplorerSidebarFrameWidth({ ...next, resize: released, resizeWidth: 480 }),
      ).toBe(360);
    });

    it("settles a release at the already-committed width without retaining ownership", () => {
      const released = finishExplorerSidebarResize(dragging, allocation.width, true);
      expect(reconcileExplorerSidebarResize(released, allocation)).toBeNull();
    });

    it("keeps an earlier released handoff when a later touch fails before activation", () => {
      const released = finishExplorerSidebarResize(dragging, 480, true);
      const finalized = finishExplorerSidebarResize(released, 480, false);
      expect(finalized).toBe(released);
      expect(
        resolveExplorerSidebarFrameWidth({ ...allocation, resize: finalized, resizeWidth: 480 }),
      ).toBe(480);
    });
  });
});
