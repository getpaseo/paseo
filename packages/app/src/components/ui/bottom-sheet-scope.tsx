import React, {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  type MutableRefObject,
  type ReactNode,
} from "react";
import { StyleSheet, type StyleProp, type ViewStyle } from "react-native";
import type { GestureType } from "react-native-gesture-handler";

/**
 * Ref for a drag gesture inside the sheet's content, set through the gesture's `withRef`. Keep it
 * out of worklet closures: Reanimated freezes captured objects in dev, and RNGH can then no longer
 * set `.current`.
 */
export type SheetContentDragGesture = MutableRefObject<GestureType | undefined>;

/**
 * Registers a child's drag with the sheet, so the sheet's content pan waits for it to fail and the
 * child keeps the touch instead of moving the sheet. Returns the unregister. Call it after the
 * gesture has attached: RNGH resolves the ref to a handler tag when the sheet builds its pan, and
 * drops a ref that is still empty.
 */
export type AttachSheetContentDrag = (gesture: SheetContentDragGesture) => () => void;

export interface SheetScrollMetricsReporter {
  registerScroll: () => () => void;
  reportLayoutHeight: (height: number) => void;
  reportContentHeight: (height: number) => void;
  remeasure?: () => void;
}

interface BottomSheetScopeValue {
  attachContentDrag: AttachSheetContentDrag;
  reportScrollMetrics?: SheetScrollMetricsReporter;
}

const BottomSheetScopeContext = createContext<BottomSheetScopeValue | null>(null);

export function BottomSheetScope({
  attachContentDrag,
  reportScrollMetrics,
  children,
}: BottomSheetScopeValue & { children: ReactNode }) {
  const value = useMemo(
    () => ({ attachContentDrag, reportScrollMetrics }),
    [attachContentDrag, reportScrollMetrics],
  );
  return (
    <BottomSheetScopeContext.Provider value={value}>{children}</BottomSheetScopeContext.Provider>
  );
}

export function useIsInsideBottomSheet(): boolean {
  return useContext(BottomSheetScopeContext) !== null;
}

export function useAttachSheetContentDrag(): AttachSheetContentDrag | undefined {
  return useContext(BottomSheetScopeContext)?.attachContentDrag;
}

type ScrollStyleMode = "fixed" | "flex" | "auto";

function getScrollStyleMode(style: StyleProp<ViewStyle>): ScrollStyleMode {
  const flat = StyleSheet.flatten(style);
  if (
    (typeof flat?.flex === "number" && flat.flex > 0) ||
    (typeof flat?.flexGrow === "number" && flat.flexGrow > 0)
  ) {
    return "flex";
  }
  if (typeof flat?.height === "number" || typeof flat?.maxHeight === "number") {
    return "fixed";
  }
  return "auto";
}

export function useSheetScrollMetricsProps<
  L extends { nativeEvent: { layout: { height: number } } },
>(
  enabled: boolean,
  onLayout: ((event: L) => void) | undefined,
  onContentSizeChange: ((width: number, height: number) => void) | undefined,
  style?: StyleProp<ViewStyle>,
): {
  onLayout: ((event: L) => void) | undefined;
  onContentSizeChange: ((width: number, height: number) => void) | undefined;
} {
  const reporter = useContext(BottomSheetScopeContext)?.reportScrollMetrics;
  const active = enabled && reporter !== undefined;
  const styleMode = getScrollStyleMode(style);
  const prevStyleModeRef = useRef<ScrollStyleMode | null>(null);
  useLayoutEffect(() => {
    if (!active || !reporter) {
      prevStyleModeRef.current = null;
      return undefined;
    }
    return reporter.registerScroll();
  }, [active, reporter]);
  useLayoutEffect(() => {
    if (!active || !reporter) {
      prevStyleModeRef.current = null;
      return;
    }
    const previous = prevStyleModeRef.current;
    prevStyleModeRef.current = styleMode;
    if (previous !== null && previous !== styleMode) {
      reporter.remeasure?.();
    }
  }, [active, reporter, styleMode]);
  const handleLayout = useCallback(
    (event: L) => {
      if (active && reporter) {
        reporter.reportLayoutHeight(event.nativeEvent.layout.height);
      }
      onLayout?.(event);
    },
    [active, onLayout, reporter],
  );
  const handleContentSizeChange = useCallback(
    (width: number, height: number) => {
      if (active && reporter) {
        reporter.reportContentHeight(height);
      }
      onContentSizeChange?.(width, height);
    },
    [active, onContentSizeChange, reporter],
  );
  return active
    ? { onLayout: handleLayout, onContentSizeChange: handleContentSizeChange }
    : { onLayout, onContentSizeChange };
}
