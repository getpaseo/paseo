import React, { act, Profiler, useCallback } from "react";
import { createRoot, type Root } from "react-dom/client";
import { View } from "react-native";
import { useSharedValue, type SharedValue } from "react-native-reanimated";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import {
  createNativePointerCapabilitiesSource,
  PointerCapabilitiesProvider,
} from "@/hooks/pointer-capabilities";
import { RESIZE_ACTIVATION_OFFSET, RESIZE_FAIL_OFFSET } from "./geometry";
import { ResizeHandle, type ResizeDrag } from "./handle";
import { useSplitResize, type SplitResize, type SplitResizeInput } from "./use-split-resize";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root;
let host: HTMLDivElement;

const CONTAINER_STYLE = { flex: 1, position: "relative" } as const;

interface CapturedState {
  resize: SplitResize;
  liveSizes: SharedValue<number[]>;
  containerSize: SharedValue<number>;
}

let captured: CapturedState | null = null;
function captureState(state: CapturedState) {
  captured = state;
}

beforeEach(async () => {
  vi.stubGlobal("React", React);
  captured = null;
  await page.viewport(900, 600);
  host = document.createElement("div");
  host.style.cssText =
    "position: fixed; top: 0; left: 0; width: 600px; height: 400px; display: flex;";
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

interface GestureInternals {
  config: {
    enabled?: boolean;
    runOnJS?: boolean;
    activeOffsetXStart?: number;
    activeOffsetXEnd?: number;
    activeOffsetYStart?: number;
    activeOffsetYEnd?: number;
    failOffsetXStart?: number;
    failOffsetXEnd?: number;
    failOffsetYStart?: number;
    failOffsetYEnd?: number;
    hitSlop?: { left?: number; right?: number; top?: number; bottom?: number };
  };
  handlers: {
    onBegin?: (event: { absoluteX: number; absoluteY: number }) => void;
    onStart?: (event: { absoluteX: number; absoluteY: number }) => void;
    onUpdate?: (event: { absoluteX: number; absoluteY: number }) => void;
    onEnd?: (event: { absoluteX: number; absoluteY: number }, success: boolean) => void;
    onFinalize?: (event: { absoluteX: number; absoluteY: number }, success: boolean) => void;
  };
}

function inspectGesture(drag: ResizeDrag): GestureInternals {
  if (!drag.gesture) {
    throw new Error("Expected a gesture drag, got web-pointer drag");
  }
  return drag.gesture as unknown as GestureInternals;
}

interface HarnessProps {
  axis: "horizontal" | "vertical";
  enabled?: boolean;
  index?: number;
  sizes: number[] | SharedValue<number[]>;
  containerSizePx: number;
  measureContainerSize?: () => number;
  minSize?: number;
  onResize: (sizes: number[]) => void;
  onCancel?: () => void;
  onCapture: (state: CapturedState) => void;
}

function SplitResizeHarness({
  axis,
  enabled = true,
  index = 0,
  sizes,
  containerSizePx,
  measureContainerSize,
  minSize,
  onResize,
  onCancel,
  onCapture,
}: HarnessProps) {
  const containerSize = useSharedValue(containerSizePx);
  containerSize.value = containerSizePx;
  const initialSizes = Array.isArray(sizes) ? sizes : sizes.value;
  const liveSizes = useSharedValue(initialSizes);

  const handlePreview = useCallback(
    (nextSizes: number[]) => {
      "worklet";
      liveSizes.value = nextSizes;
    },
    [liveSizes],
  );

  const input: SplitResizeInput = {
    axis,
    enabled,
    index,
    sizes,
    containerSize,
    measureContainerSize,
    minSize,
    onPreview: handlePreview,
    onResize,
    onCancel,
  };
  const resize = useSplitResize(input);
  onCapture({ resize, liveSizes, containerSize });

  return (
    <View style={CONTAINER_STYLE}>
      <ResizeHandle
        placement={axis === "horizontal" ? "column-divider" : "row-divider"}
        pressed={resize.pressed}
        drag={resize.drag}
        testID="split-handle"
      />
    </View>
  );
}

describe("useSplitResize (native/touch UI-thread gesture path)", () => {
  const nativePointer = createNativePointerCapabilitiesSource();

  it("configures a UI-thread Gesture.Pan (runOnJS unset) with axis offsets and hitSlop", async () => {
    const onResize = vi.fn();

    await act(async () => {
      root.render(
        <PointerCapabilitiesProvider value={nativePointer}>
          <SplitResizeHarness
            axis="horizontal"
            sizes={[0.5, 0.5]}
            containerSizePx={500}
            onResize={onResize}
            onCapture={captureState}
          />
        </PointerCapabilitiesProvider>,
      );
    });

    const horizontal = inspectGesture(captured!.resize.drag);
    expect(horizontal.config.runOnJS).not.toBe(true);
    expect(horizontal.config.enabled).toBe(true);
    expect(horizontal.config.activeOffsetXStart).toBe(-RESIZE_ACTIVATION_OFFSET);
    expect(horizontal.config.activeOffsetXEnd).toBe(RESIZE_ACTIVATION_OFFSET);
    expect(horizontal.config.failOffsetYStart).toBe(-RESIZE_FAIL_OFFSET);
    expect(horizontal.config.failOffsetYEnd).toBe(RESIZE_FAIL_OFFSET);
    expect(horizontal.config.hitSlop).toEqual({ left: 8, right: 8, top: 0, bottom: 0 });

    await act(async () => {
      root.render(
        <PointerCapabilitiesProvider value={nativePointer}>
          <SplitResizeHarness
            axis="vertical"
            sizes={[0.5, 0.5]}
            containerSizePx={400}
            onResize={onResize}
            onCapture={captureState}
          />
        </PointerCapabilitiesProvider>,
      );
    });

    const vertical = inspectGesture(captured!.resize.drag);
    expect(vertical.config.runOnJS).not.toBe(true);
    expect(vertical.config.activeOffsetYStart).toBe(-RESIZE_ACTIVATION_OFFSET);
    expect(vertical.config.activeOffsetYEnd).toBe(RESIZE_ACTIVATION_OFFSET);
    expect(vertical.config.failOffsetXStart).toBe(-RESIZE_FAIL_OFFSET);
    expect(vertical.config.failOffsetXEnd).toBe(RESIZE_FAIL_OFFSET);
    expect(vertical.config.hitSlop).toEqual({ left: 0, right: 0, top: 8, bottom: 8 });
  });

  it("updates liveSizes directly on move with zero React commits, clamps, and commits once on release", async () => {
    const onCommit = vi.fn();
    const onResize = vi.fn();

    await act(async () => {
      root.render(
        <PointerCapabilitiesProvider value={nativePointer}>
          <Profiler id="split-native" onRender={onCommit}>
            <SplitResizeHarness
              axis="horizontal"
              sizes={[0.5, 0.5]}
              containerSizePx={500}
              onResize={onResize}
              onCapture={captureState}
            />
          </Profiler>
        </PointerCapabilitiesProvider>,
      );
    });

    const gesture = inspectGesture(captured!.resize.drag);
    await act(async () => {
      gesture.handlers.onBegin?.({ absoluteX: 250, absoluteY: 100 });
      gesture.handlers.onStart?.({ absoluteX: 260, absoluteY: 100 });
    });
    expect(captured!.liveSizes.value[0]).toBeCloseTo(0.52, 6);
    expect(captured!.liveSizes.value[1]).toBeCloseTo(0.48, 6);
    expect(onResize).not.toHaveBeenCalled();

    // Clear React commit counter once the drag is active: subsequent moves must cause 0 commits.
    onCommit.mockClear();

    for (const absoluteX of [300, 350, 400, 800]) {
      gesture.handlers.onUpdate?.({ absoluteX, absoluteY: 100 });
    }

    // Clamped to 1 - MIN_SPLIT_SIZE = 0.9 on the 800px overshoot.
    expect(captured!.liveSizes.value[0]).toBeCloseTo(0.9, 6);
    expect(captured!.liveSizes.value[1]).toBeCloseTo(0.1, 6);
    expect(onCommit).not.toHaveBeenCalled();
    expect(onResize).not.toHaveBeenCalled();

    await act(async () => {
      gesture.handlers.onEnd?.({ absoluteX: 800, absoluteY: 100 }, true);
      gesture.handlers.onFinalize?.({ absoluteX: 800, absoluteY: 100 }, true);
    });

    expect(onResize).toHaveBeenCalledTimes(1);
    expect(onResize.mock.calls[0]?.[0][0]).toBeCloseTo(0.9, 6);
    expect(onResize.mock.calls[0]?.[0][1]).toBeCloseTo(0.1, 6);
  });

  it("cancels without committing when gesture ends with success=false, and ignores zero containerSize", async () => {
    const onResize = vi.fn();
    const onCancel = vi.fn();

    await act(async () => {
      root.render(
        <PointerCapabilitiesProvider value={nativePointer}>
          <SplitResizeHarness
            axis="vertical"
            sizes={[0.5, 0.5]}
            containerSizePx={400}
            onResize={onResize}
            onCancel={onCancel}
            onCapture={captureState}
          />
        </PointerCapabilitiesProvider>,
      );
    });

    const gesture = inspectGesture(captured!.resize.drag);
    await act(async () => {
      gesture.handlers.onBegin?.({ absoluteX: 100, absoluteY: 200 });
      gesture.handlers.onStart?.({ absoluteX: 100, absoluteY: 220 });
      gesture.handlers.onUpdate?.({ absoluteX: 100, absoluteY: 280 });
      gesture.handlers.onEnd?.({ absoluteX: 100, absoluteY: 280 }, false);
      gesture.handlers.onFinalize?.({ absoluteX: 100, absoluteY: 280 }, false);
    });

    expect(onResize).not.toHaveBeenCalled();
    expect(onCancel).toHaveBeenCalledTimes(1);

    // Zero containerSize must abort cleanly.
    captured!.containerSize.value = 0;
    captured!.liveSizes.value = [0.5, 0.5];
    await act(async () => {
      gesture.handlers.onBegin?.({ absoluteX: 100, absoluteY: 200 });
      gesture.handlers.onStart?.({ absoluteX: 100, absoluteY: 240 });
      gesture.handlers.onUpdate?.({ absoluteX: 100, absoluteY: 280 });
      gesture.handlers.onEnd?.({ absoluteX: 100, absoluteY: 280 }, true);
      gesture.handlers.onFinalize?.({ absoluteX: 100, absoluteY: 280 }, true);
    });
    expect(captured!.liveSizes.value).toEqual([0.5, 0.5]);
    expect(onResize).not.toHaveBeenCalled();
  });

  it("reads starting ratios from a SharedValue<number[]> when provided", async () => {
    const onResize = vi.fn();
    let sharedStartSizes: SharedValue<number[]> | null = null;

    function SharedSizesScene() {
      const sizes = useSharedValue([0.3, 0.7]);
      sharedStartSizes = sizes;
      return (
        <SplitResizeHarness
          axis="vertical"
          sizes={sizes}
          containerSizePx={400}
          onResize={onResize}
          onCapture={captureState}
        />
      );
    }

    await act(async () => {
      root.render(
        <PointerCapabilitiesProvider value={nativePointer}>
          <SharedSizesScene />
        </PointerCapabilitiesProvider>,
      );
    });

    // Mutate SharedValue without re-rendering React, simulating onLayout update.
    sharedStartSizes!.value = [0.4, 0.6];

    const gesture = inspectGesture(captured!.resize.drag);
    await act(async () => {
      gesture.handlers.onBegin?.({ absoluteX: 100, absoluteY: 160 });
      gesture.handlers.onStart?.({ absoluteX: 100, absoluteY: 200 });
      gesture.handlers.onEnd?.({ absoluteX: 100, absoluteY: 200 }, true);
      gesture.handlers.onFinalize?.({ absoluteX: 100, absoluteY: 200 }, true);
    });

    expect(onResize).toHaveBeenCalledTimes(1);
    expect(onResize.mock.calls[0]?.[0][0]).toBeCloseTo(0.5, 6);
    expect(onResize.mock.calls[0]?.[0][1]).toBeCloseTo(0.5, 6);
  });
});

describe("useSplitResize (web-pointer transport)", () => {
  it("tracks moves with zero React commits, uses measureContainerSize, and commits once on pointerup", async () => {
    const onCommit = vi.fn();
    const onResize = vi.fn();
    const measureContainerSize = vi.fn(() => 500);

    await act(async () => {
      root.render(
        <Profiler id="split-web" onRender={onCommit}>
          <SplitResizeHarness
            axis="horizontal"
            sizes={[0.5, 0.5]}
            containerSizePx={0}
            measureContainerSize={measureContainerSize}
            onResize={onResize}
            onCapture={captureState}
          />
        </Profiler>,
      );
    });

    const handle = host.querySelector<HTMLElement>('[data-testid="split-handle"]');
    if (!handle) throw new Error("Missing split-handle");

    act(() => {
      handle.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, pointerId: 1, clientX: 250, clientY: 50 }),
      );
    });
    expect(measureContainerSize).toHaveBeenCalledTimes(1);
    onCommit.mockClear();

    for (const clientX of [275, 300, 350]) {
      act(() => {
        window.dispatchEvent(
          new PointerEvent("pointermove", { bubbles: true, pointerId: 1, clientX, clientY: 50 }),
        );
      });
    }
    expect(onCommit).not.toHaveBeenCalled();
    expect(captured!.liveSizes.value[0]).toBeCloseTo(0.7, 6);
    expect(captured!.liveSizes.value[1]).toBeCloseTo(0.3, 6);
    expect(onResize).not.toHaveBeenCalled();

    act(() => {
      window.dispatchEvent(
        new PointerEvent("pointerup", { bubbles: true, pointerId: 1, clientX: 350, clientY: 50 }),
      );
    });
    expect(onResize).toHaveBeenCalledTimes(1);
    expect(onResize.mock.calls[0]?.[0][0]).toBeCloseTo(0.7, 6);
    expect(onResize.mock.calls[0]?.[0][1]).toBeCloseTo(0.3, 6);
  });

  it("cancels an active web-pointer drag when disabled mid-drag or on pointercancel", async () => {
    const onResize = vi.fn();
    const onCancel = vi.fn();

    await act(async () => {
      root.render(
        <SplitResizeHarness
          axis="horizontal"
          sizes={[0.5, 0.5]}
          containerSizePx={500}
          onResize={onResize}
          onCancel={onCancel}
          onCapture={captureState}
        />,
      );
    });

    const handle = host.querySelector<HTMLElement>('[data-testid="split-handle"]')!;
    act(() => {
      handle.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, pointerId: 1, clientX: 250, clientY: 50 }),
      );
      window.dispatchEvent(
        new PointerEvent("pointermove", { bubbles: true, pointerId: 1, clientX: 300, clientY: 50 }),
      );
      window.dispatchEvent(
        new PointerEvent("pointercancel", {
          bubbles: true,
          pointerId: 1,
          clientX: 300,
          clientY: 50,
        }),
      );
    });
    expect(onResize).not.toHaveBeenCalled();
    expect(onCancel).toHaveBeenCalledTimes(1);

    // Disable mid-drag: live preview updates before disable, then pressed clears and pointerup does not commit.
    act(() => {
      handle.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, pointerId: 1, clientX: 250, clientY: 50 }),
      );
      window.dispatchEvent(
        new PointerEvent("pointermove", { bubbles: true, pointerId: 1, clientX: 325, clientY: 50 }),
      );
    });
    expect(captured!.resize.pressed).toBe(true);
    expect(captured!.liveSizes.value[0]).toBeCloseTo(0.65, 6);

    await act(async () => {
      root.render(
        <SplitResizeHarness
          axis="horizontal"
          enabled={false}
          sizes={[0.5, 0.5]}
          containerSizePx={500}
          onResize={onResize}
          onCancel={onCancel}
          onCapture={captureState}
        />,
      );
    });
    expect(captured!.resize.pressed).toBe(false);
    act(() => {
      window.dispatchEvent(
        new PointerEvent("pointerup", { bubbles: true, pointerId: 1, clientX: 325, clientY: 50 }),
      );
    });
    expect(onResize).not.toHaveBeenCalled();
  });
});
