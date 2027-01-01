import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent as RNPointerEvent } from "react-native";
import { Gesture } from "react-native-gesture-handler";
import { useSharedValue } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { isWeb } from "@/constants/platform";
import { usePointerCapabilities } from "@/hooks/pointer-capabilities";
import { useStableEvent } from "@/hooks/use-stable-event";
import { RESIZE_ACTIVATION_OFFSET, RESIZE_FAIL_OFFSET } from "./geometry";
import type { ResizeDrag } from "./handle";
import { resolveResizeHandleInteraction } from "./split-drag";

export type ResizeAxis = "horizontal" | "vertical";

export interface AxisResizeHitSlop {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface AxisResizeDragInput<TSettled = void> {
  axis: ResizeAxis;
  enabled: boolean;
  /**
   * Worklet called when a drag starts. Return `false` to abort (e.g. zero container size).
   * On fine-pointer web this runs synchronously on `pointerdown`; on native/GPUI/touch it runs
   * on the UI thread in `Gesture.Pan().onStart`.
   */
  onDragStart?: () => boolean | void;
  /**
   * Worklet called on every move with the signed pixel delta from the initial press along `axis`.
   * On native/GPUI/touch this runs purely on the UI thread with zero JS round-trips.
   */
  onDragMove: (deltaPx: number) => void;
  /**
   * Worklet called once when a started drag finishes (`success` is `false` on cancel).
   * Returns a settled payload to forward to `onCommit` on the JS thread, or `undefined` to skip.
   */
  onDragEnd?: (success: boolean) => TSettled | undefined;
  /**
   * JS callback invoked once on release with the payload returned by `onDragEnd`.
   * Runs synchronously on web-pointer release and via `scheduleOnRN` from the UI-thread gesture.
   */
  onCommit?: (settled: TSettled, success: boolean) => void;
  /**
   * Optional JS callback run before `onDragStart` on web (e.g. synchronous DOM size measurement
   * without a ResizeObserver). Never invoked on native/GPUI.
   */
  onBeforeWebStart?: () => void;
  /** Optional JS callback notified when an active drag starts or finishes. */
  onActiveChange?: (active: boolean) => void;
  /** Optional Gesture.Pan hit slop override. Defaults to 8px across `axis`. */
  hitSlop?: AxisResizeHitSlop;
}

export interface AxisResizeDrag {
  drag: ResizeDrag;
  /** The handle is held, whether or not the pointer has crossed the pan activation threshold. */
  pressed: boolean;
  /** A drag has started and owns live preview updates. */
  dragging: boolean;
}

const HORIZONTAL_HIT_SLOP: AxisResizeHitSlop = { left: 8, right: 8, top: 0, bottom: 0 };
const VERTICAL_HIT_SLOP: AxisResizeHitSlop = { left: 0, right: 0, top: 8, bottom: 8 };

function resetWindowHorizontalScroll() {
  // Clamp any browser scroll introduced while dragging past the viewport edge.
  if (window.scrollX === 0) {
    return;
  }
  window.scrollTo(0, window.scrollY);
}

interface ActivePointerSession {
  pointerStart: number;
  hasMoved: boolean;
  cancel: () => void;
}

/**
 * Shared single-axis drag primitive backing both edge-panel resizes (`useEdgeResize`) and split
 * divider resizes (`useSplitResize`).
 *
 * - Native / GPUI / touch: UI-thread `Gesture.Pan()` worklet with zero JS round-trips during move
 *   and a single `scheduleOnRN` handoff on release.
 * - Fine-pointer web: DOM `pointerdown` with `setPointerCapture` and horizontal scroll clamping so
 *   dragging across panes or past viewport edges stays locked to the pointer.
 */
export function useAxisResizeDrag<TSettled = void>({
  axis,
  enabled,
  onDragStart,
  onDragMove,
  onDragEnd,
  onCommit,
  onBeforeWebStart,
  onActiveChange,
  hitSlop,
}: AxisResizeDragInput<TSettled>): AxisResizeDrag {
  const { finePointer } = usePointerCapabilities();
  const interaction = resolveResizeHandleInteraction({ finePointer, isWeb });
  const pressPos = useSharedValue(0);
  const activeWorklet = useSharedValue(false);
  const [pressed, setPressed] = useState(false);
  const [dragging, setDragging] = useState(false);
  const activePointersRef = useRef(new Map<number, ActivePointerSession>());

  // Disabling removes the handle, and with it the gesture that would have reported the release.
  if (!enabled && (pressed || dragging)) {
    setPressed(false);
    setDragging(false);
  }

  const cancelAllPointerSessions = useCallback(() => {
    if (activePointersRef.current.size === 0) {
      return;
    }
    const sessions = Array.from(activePointersRef.current.values());
    activePointersRef.current.clear();
    for (const session of sessions) {
      session.cancel();
    }
  }, []);

  useEffect(() => {
    if (!enabled) {
      cancelAllPointerSessions();
    }
  }, [cancelAllPointerSessions, enabled]);

  useEffect(() => cancelAllPointerSessions, [cancelAllPointerSessions]);

  const runBeforeWebStart = useStableEvent(() => {
    onBeforeWebStart?.();
  });
  const runWebStart = useStableEvent(() => (onDragStart ? onDragStart() : true));
  const runWebMove = useStableEvent((deltaPx: number) => {
    onDragMove(deltaPx);
  });
  const runWebEnd = useStableEvent((success: boolean) =>
    onDragEnd ? onDragEnd(success) : undefined,
  );
  const runCommit = useStableEvent((settled: TSettled, success: boolean) => {
    onCommit?.(settled, success);
  });
  const runActiveChange = useStableEvent((active: boolean) => {
    onActiveChange?.(active);
  });

  const handlePress = useStableEvent(() => {
    setPressed(true);
  });
  const handleStart = useStableEvent(() => {
    setDragging(true);
    onActiveChange?.(true);
  });
  const handleRelease = useStableEvent(() => {
    setPressed(false);
    setDragging(false);
    onActiveChange?.(false);
  });

  const handlePointerDown = useCallback(
    (event: RNPointerEvent) => {
      if (!enabled) {
        return;
      }
      const hitAreaElement = event.currentTarget as unknown as HTMLElement | null;
      if (!hitAreaElement) {
        return;
      }

      const pointerId = event.nativeEvent.pointerId;
      if (activePointersRef.current.has(pointerId)) {
        return;
      }

      runBeforeWebStart();
      if (runWebStart() === false) {
        return;
      }

      const pointerStart =
        axis === "horizontal" ? event.nativeEvent.clientX : event.nativeEvent.clientY;

      event.preventDefault();
      event.stopPropagation();
      const pointerCaptureElement = hitAreaElement;
      try {
        pointerCaptureElement.setPointerCapture?.(pointerId);
      } catch {
        // Synthetic or already-released pointers cannot be captured (W3C Pointer Events NotFoundError).
      }
      resetWindowHorizontalScroll();

      function detachListeners() {
        try {
          if (pointerCaptureElement.hasPointerCapture?.(pointerId)) {
            pointerCaptureElement.releasePointerCapture(pointerId);
          }
        } catch {
          // Element may already be detached when cleanup runs on unmount.
        }
        resetWindowHorizontalScroll();
        window.removeEventListener("scroll", handleWindowScroll);
        window.removeEventListener("pointermove", handlePointerMove);
        window.removeEventListener("pointerup", handlePointerEnd);
        window.removeEventListener("pointercancel", handlePointerEnd);
      }

      function cleanup() {
        activePointersRef.current.delete(pointerId);
        detachListeners();
        const stillActive = activePointersRef.current.size > 0;
        setPressed(stillActive);
        setDragging(stillActive);
        if (!stillActive) {
          runActiveChange(false);
        }
      }

      function handleWindowScroll() {
        resetWindowHorizontalScroll();
      }

      function handlePointerMove(moveEvent: PointerEvent) {
        if (moveEvent.pointerId !== pointerId) {
          return;
        }
        const session = activePointersRef.current.get(pointerId);
        if (!session) {
          return;
        }

        moveEvent.preventDefault();
        session.hasMoved = true;
        const pointerCurrent = axis === "horizontal" ? moveEvent.clientX : moveEvent.clientY;
        runWebMove(pointerCurrent - session.pointerStart);
      }

      function handlePointerEnd(endEvent: PointerEvent) {
        if (endEvent.pointerId !== pointerId) {
          return;
        }
        const session = activePointersRef.current.get(pointerId);
        const success = endEvent.type === "pointerup";
        if (session?.hasMoved) {
          const settled = runWebEnd(success);
          if (settled !== undefined) {
            runCommit(settled, success);
          }
        }
        cleanup();
      }

      activePointersRef.current.set(pointerId, {
        pointerStart,
        hasMoved: false,
        cancel: detachListeners,
      });
      setPressed(true);
      setDragging(true);
      runActiveChange(true);

      window.addEventListener("scroll", handleWindowScroll, { passive: true });
      window.addEventListener("pointermove", handlePointerMove);
      window.addEventListener("pointerup", handlePointerEnd);
      window.addEventListener("pointercancel", handlePointerEnd);
    },
    [
      axis,
      enabled,
      runActiveChange,
      runBeforeWebStart,
      runCommit,
      runWebEnd,
      runWebMove,
      runWebStart,
    ],
  );

  const resolvedHitSlop =
    hitSlop ?? (axis === "horizontal" ? HORIZONTAL_HIT_SLOP : VERTICAL_HIT_SLOP);
  const hasWebStart = isWeb && Boolean(onBeforeWebStart);

  const gesture = useMemo(() => {
    const isHorizontal = axis === "horizontal";
    const pan = Gesture.Pan()
      .enabled(enabled)
      .hitSlop(resolvedHitSlop)
      .onBegin((event) => {
        pressPos.value = isHorizontal ? event.absoluteX : event.absoluteY;
        activeWorklet.value = false;
        if (hasWebStart) {
          scheduleOnRN(runBeforeWebStart);
        }
        scheduleOnRN(handlePress);
      })
      .onStart((event) => {
        const started = onDragStart ? onDragStart() : true;
        if (started === false) {
          activeWorklet.value = false;
          return;
        }
        activeWorklet.value = true;
        const currentPos = isHorizontal ? event.absoluteX : event.absoluteY;
        onDragMove(currentPos - pressPos.value);
        scheduleOnRN(handleStart);
      })
      .onUpdate((event) => {
        if (!activeWorklet.value) {
          return;
        }
        // Measured from the press, so the edge/divider stays under the pointer: Gesture Handler
        // resets web translation when the pan activates.
        const currentPos = isHorizontal ? event.absoluteX : event.absoluteY;
        onDragMove(currentPos - pressPos.value);
      })
      .onEnd((_event, success) => {
        if (!activeWorklet.value) {
          return;
        }
        activeWorklet.value = false;
        const settled = onDragEnd ? onDragEnd(success) : undefined;
        if (settled !== undefined) {
          scheduleOnRN(runCommit, settled, success);
        }
      })
      .onFinalize(() => {
        activeWorklet.value = false;
        scheduleOnRN(handleRelease);
      });

    // Movement across the handle only, so a finger dragging down the touch grip scrolls the
    // panel instead of resizing.
    return isHorizontal
      ? pan
          .activeOffsetX([-RESIZE_ACTIVATION_OFFSET, RESIZE_ACTIVATION_OFFSET])
          .failOffsetY([-RESIZE_FAIL_OFFSET, RESIZE_FAIL_OFFSET])
      : pan
          .activeOffsetY([-RESIZE_ACTIVATION_OFFSET, RESIZE_ACTIVATION_OFFSET])
          .failOffsetX([-RESIZE_FAIL_OFFSET, RESIZE_FAIL_OFFSET]);
  }, [
    activeWorklet,
    axis,
    enabled,
    handlePress,
    handleRelease,
    handleStart,
    hasWebStart,
    onDragEnd,
    onDragMove,
    onDragStart,
    pressPos,
    resolvedHitSlop,
    runBeforeWebStart,
    runCommit,
  ]);

  const drag = useMemo<ResizeDrag>(
    () => (interaction === "web-pointer" ? { onPointerDown: handlePointerDown } : { gesture }),
    [gesture, handlePointerDown, interaction],
  );

  return { drag, pressed, dragging };
}
