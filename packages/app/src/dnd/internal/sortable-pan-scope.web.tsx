import type { ReactElement, RefObject } from "react";
import type { GestureType } from "react-native-gesture-handler";
import type { DragAxis } from "../types";

export interface SortablePanScopeProps {
  axis: DragAxis;
  disabled: boolean;
  simultaneousGestureRef?: RefObject<GestureType | undefined>;
  children: ReactElement;
}

export const REQUIRES_TRANSFORM_HOST_EPOCH_RESET = false;

export function SortablePanScope({ children }: SortablePanScopeProps): ReactElement {
  return children;
}
