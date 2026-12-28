import type { ReactNode } from "react";
import type { StyleProp, ViewStyle } from "react-native";
import type { Dim } from "./backdrop";

/** What a platform's dialog fade draws. The web and native files each implement it. */
export interface DialogFadeOverlayProps {
  closing: boolean;
  /** On screen only to keep the dim up for dialogs above it: nothing of its own shows or answers input. */
  inert: boolean;
  dim: Dim;
  backdropColor: string;
  /** The root, which holds the dim and the layer. */
  style: StyleProp<ViewStyle>;
  /** The layer that holds the dialog and fades with it. */
  layerStyle: StyleProp<ViewStyle>;
  testID?: string;
  children: ReactNode;
}
