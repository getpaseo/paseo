import { useEffect, type ReactElement, type RefObject } from "react";
import { View } from "react-native";
import { GestureDetector, type GestureType } from "react-native-gesture-handler";
import { usesTouchLongPressHold } from "@/constants/touch-timing";
import type { DragAxis } from "../types";
import { useDragRuntime } from "./components";
import {
  createNativeDragGroupController,
  NativeDragGroupContext,
} from "./driver/native-drag-group";
import { useNativePanGesture } from "./driver/use-native-pan";

export interface SortablePanScopeProps {
  axis: DragAxis;
  disabled: boolean;
  simultaneousGestureRef?: RefObject<GestureType | undefined>;
  children: ReactElement;
}

function PassThroughPanScope({ children }: SortablePanScopeProps): ReactElement {
  return children;
}

function NativeSortablePanScope({
  axis,
  disabled,
  simultaneousGestureRef,
  children,
}: SortablePanScopeProps): ReactElement {
  const { session, overlayX, overlayY } = useDragRuntime();
  const { ctrl, panGesture } = useNativePanGesture({
    axis,
    disabled,
    simultaneousGestureRef,
    overlayX,
    overlayY,
    createController: (host) => createNativeDragGroupController(session, host),
  });
  useEffect(() => {
    if (disabled) ctrl.dispose();
  }, [ctrl, disabled]);

  return (
    <NativeDragGroupContext.Provider value={ctrl}>
      <GestureDetector gesture={panGesture}>
        <View collapsable={false}>{children}</View>
      </GestureDetector>
    </NativeDragGroupContext.Provider>
  );
}

export const REQUIRES_TRANSFORM_HOST_EPOCH_RESET = usesTouchLongPressHold;

export const SortablePanScope = usesTouchLongPressHold
  ? NativeSortablePanScope
  : PassThroughPanScope;
