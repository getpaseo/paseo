import { describe, expect, it } from "vitest";
import {
  areNativeGeometryEventsEqual,
  areViewportSnapshotsEqual,
  buildViewportSnapshotFromNative,
  buildViewportSnapshotFromWeb,
  COMPACT_VIEWPORT_MAX_WIDTH,
  isCompactViewportWidth,
  isPhoneShell,
  resolveContentArea,
  ZERO_SAFE_AREA_INSETS,
} from "./viewport-model";
import type { NativeWindowGeometryEvent } from "./types";

const fallbackWindow = { width: 412, height: 915, fontScale: 1 };
const fallbackInsets = { top: 24, right: 0, bottom: 16, left: 0 };

function makeNativeEvent(
  overrides: Partial<NativeWindowGeometryEvent> = {},
): NativeWindowGeometryEvent {
  return {
    bounds: { x: 0, y: 0, width: 1280, height: 800 },
    safeAreaInsets: { top: 32, right: 0, bottom: 20, left: 0 },
    verticalBarEdge: "none",
    verticalBar: null,
    bottomClearance: null,
    topBar: null,
    occlusions: [],
    divisions: [],
    fontScale: 1.15,
    ...overrides,
  };
}

describe("isCompactViewportWidth", () => {
  it("uses the 600pt boundary consistently", () => {
    expect(COMPACT_VIEWPORT_MAX_WIDTH).toBe(600);
    expect(isCompactViewportWidth(390)).toBe(true);
    expect(isCompactViewportWidth(599.9)).toBe(true);
    expect(isCompactViewportWidth(600)).toBe(false);
    expect(isCompactViewportWidth(1280)).toBe(false);
  });
});

describe("resolveContentArea and isPhoneShell", () => {
  it("subtracts horizontal safe areas, clamps negative widths to 0, and applies the 600pt threshold to usable width", () => {
    // 600pt with zero side insets stays wide; subtracting side insets below 600pt enters phone shell.
    expect(
      resolveContentArea({ width: 600, safeArea: { top: 0, right: 0, bottom: 0, left: 0 } }),
    ).toEqual({ x: 0, width: 600 });
    expect(isPhoneShell({ width: 600, safeArea: { top: 0, right: 0, bottom: 0, left: 0 } })).toBe(
      false,
    );

    expect(
      resolveContentArea({ width: 683, safeArea: { top: 0, right: 0, bottom: 0, left: 84 } }),
    ).toEqual({ x: 84, width: 599 });
    expect(isPhoneShell({ width: 683, safeArea: { top: 0, right: 0, bottom: 0, left: 84 } })).toBe(
      true,
    );

    expect(
      resolveContentArea({ width: 684, safeArea: { top: 0, right: 0, bottom: 0, left: 84 } }),
    ).toEqual({ x: 84, width: 600 });
    expect(isPhoneShell({ width: 684, safeArea: { top: 0, right: 0, bottom: 0, left: 84 } })).toBe(
      false,
    );

    // Clamps to zero when side insets exceed total width.
    expect(
      resolveContentArea({ width: 100, safeArea: { top: 0, right: 80, bottom: 0, left: 80 } }),
    ).toEqual({ x: 80, width: 0 });
    expect(isPhoneShell({ width: 100, safeArea: { top: 0, right: 80, bottom: 0, left: 80 } })).toBe(
      true,
    );
  });
});

describe("buildViewportSnapshotFromNative", () => {
  it("falls back to window dimensions and insets when the native module has not emitted", () => {
    const result = buildViewportSnapshotFromNative({
      nativeEvent: null,
      fallbackWindow,
      fallbackInsets,
    });

    expect(result.windowLayout).toBeNull();
    expect(result.snapshot).toEqual({
      width: 412,
      height: 915,
      safeArea: fallbackInsets,
      topBand: null,
      divisions: [],
      verticalBarEdge: "none",
      verticalBar: null,
      occlusions: [],
      fontScale: 1,
      windowLayout: null,
    });
  });

  it("ignores non-positive native bounds and preserves fallback dimensions", () => {
    const result = buildViewportSnapshotFromNative({
      nativeEvent: makeNativeEvent({ bounds: { x: 0, y: 0, width: 0, height: 800 } }),
      fallbackWindow,
      fallbackInsets,
    });

    expect(result.windowLayout).toBeNull();
    expect(result.snapshot.width).toBe(412);
    expect(result.snapshot.height).toBe(915);
  });

  it("commits bounds, safeAreaInsets, divisions, topBand, and fontScale from one atomic event", () => {
    // Unfolded book-style device with top bar beside status region and vertical fold division
    const nativeEvent = makeNativeEvent({
      bounds: { x: 0, y: 0, width: 669, height: 951 },
      safeAreaInsets: { top: 82, right: 0, bottom: 34, left: 0 },
      bottomClearance: 24,
      topBar: { x: 16, y: 26, width: 509, height: 44 },
      occlusions: [{ x: 525, y: 0, width: 144, height: 82 }],
      divisions: [{ x: 324, y: 0, width: 21, height: 951 }],
      fontScale: 1.1,
    });

    const result = buildViewportSnapshotFromNative({
      nativeEvent,
      fallbackWindow,
      fallbackInsets,
    });

    expect(result.windowLayout).toBe(nativeEvent);
    expect(result.snapshot).toEqual({
      width: 669,
      height: 951,
      // Top resolved to topBar.y (26) and bottom to bottomClearance (24)
      safeArea: { top: 26, right: 0, bottom: 24, left: 0 },
      topBand: { top: 26, trailingObstruction: { width: 144, height: 56 } },
      divisions: [{ x: 324, y: 0, width: 21, height: 951 }],
      verticalBarEdge: "none",
      verticalBar: null,
      occlusions: [{ x: 525, y: 0, width: 144, height: 82 }],
      fontScale: 1.1,
      windowLayout: nativeEvent,
    });
  });

  it("falls back to system insets and window fontScale when an older native binary omits them", () => {
    const nativeEvent = makeNativeEvent({
      safeAreaInsets: undefined,
      fontScale: undefined,
    });

    const result = buildViewportSnapshotFromNative({
      nativeEvent,
      fallbackWindow: { width: 800, height: 1280, fontScale: 1.25 },
      fallbackInsets: { top: 44, right: 0, bottom: 34, left: 0 },
    });

    expect(result.snapshot.width).toBe(1280);
    expect(result.snapshot.height).toBe(800);
    expect(result.snapshot.safeArea).toEqual({ top: 44, right: 0, bottom: 34, left: 0 });
    expect(result.snapshot.fontScale).toBe(1.25);
  });
});

describe("buildViewportSnapshotFromWeb", () => {
  it("includes macOS traffic light occlusions when not fullscreen", () => {
    const snapshot = buildViewportSnapshotFromWeb({
      width: 1280,
      height: 800,
      fontScale: 1,
      safeArea: ZERO_SAFE_AREA_INSETS,
      chromeObstruction: {
        topLeft: { width: 78, height: 45 },
        topRight: null,
      },
    });

    expect(snapshot.width).toBe(1280);
    expect(snapshot.occlusions).toEqual([{ x: 0, y: 0, width: 78, height: 45 }]);
  });

  it("clears desktop chrome occlusions when obstruction is empty", () => {
    const snapshot = buildViewportSnapshotFromWeb({
      width: 1280,
      height: 800,
      fontScale: 1,
      safeArea: ZERO_SAFE_AREA_INSETS,
      chromeObstruction: { topLeft: null, topRight: null },
    });

    expect(snapshot.occlusions).toEqual([]);
  });

  it("positions top-right window control occlusions on Windows and Linux", () => {
    const snapshot = buildViewportSnapshotFromWeb({
      width: 1200,
      height: 800,
      fontScale: 1,
      safeArea: ZERO_SAFE_AREA_INSETS,
      chromeObstruction: {
        topLeft: null,
        topRight: { width: 138, height: 36 },
      },
    });

    expect(snapshot.occlusions).toEqual([{ x: 1062, y: 0, width: 138, height: 36 }]);
  });

  it("zeros the top inset when requested by GPUI", () => {
    const snapshot = buildViewportSnapshotFromWeb({
      width: 1280,
      height: 800,
      fontScale: 1,
      safeArea: { top: 28, right: 0, bottom: 12, left: 0 },
      chromeObstruction: null,
      zeroTopInset: true,
    });

    expect(snapshot.safeArea).toEqual({ top: 0, right: 0, bottom: 12, left: 0 });
  });
});

describe("areNativeGeometryEventsEqual", () => {
  it("deduplicates structurally identical native geometry payloads", () => {
    const a = makeNativeEvent({ divisions: [{ x: 400, y: 0, width: 16, height: 800 }] });
    const b = makeNativeEvent({ divisions: [{ x: 400, y: 0, width: 16, height: 800 }] });
    const c = makeNativeEvent({ safeAreaInsets: { top: 44, right: 0, bottom: 20, left: 0 } });

    expect(areNativeGeometryEventsEqual(a, b)).toBe(true);
    expect(areNativeGeometryEventsEqual(a, c)).toBe(false);
  });
});

describe("areViewportSnapshotsEqual", () => {
  it("returns true for structurally identical snapshots so duplicate callbacks do not re-render", () => {
    const a = buildViewportSnapshotFromNative({
      nativeEvent: makeNativeEvent({ divisions: [{ x: 400, y: 0, width: 16, height: 800 }] }),
      fallbackWindow,
      fallbackInsets,
    }).snapshot;
    const b = buildViewportSnapshotFromNative({
      nativeEvent: makeNativeEvent({ divisions: [{ x: 400, y: 0, width: 16, height: 800 }] }),
      fallbackWindow,
      fallbackInsets,
    }).snapshot;

    expect(areViewportSnapshotsEqual(a, b)).toBe(true);
  });

  it("detects geometry, inset, division, occlusion, and fontScale changes", () => {
    const base = buildViewportSnapshotFromNative({
      nativeEvent: makeNativeEvent(),
      fallbackWindow,
      fallbackInsets,
    }).snapshot;
    const resized = buildViewportSnapshotFromNative({
      nativeEvent: makeNativeEvent({ bounds: { x: 0, y: 0, width: 480, height: 800 } }),
      fallbackWindow,
      fallbackInsets,
    }).snapshot;
    const insetChanged = buildViewportSnapshotFromNative({
      nativeEvent: makeNativeEvent({ safeAreaInsets: { top: 48, right: 0, bottom: 20, left: 0 } }),
      fallbackWindow,
      fallbackInsets,
    }).snapshot;
    const divisionChanged = buildViewportSnapshotFromNative({
      nativeEvent: makeNativeEvent({ divisions: [{ x: 632, y: 0, width: 16, height: 800 }] }),
      fallbackWindow,
      fallbackInsets,
    }).snapshot;

    expect(areViewportSnapshotsEqual(base, resized)).toBe(false);
    expect(areViewportSnapshotsEqual(base, insetChanged)).toBe(false);
    expect(areViewportSnapshotsEqual(base, divisionChanged)).toBe(false);
  });
});
