import type { ReactNode, RefObject } from "react";
import type { StyleProp, TextStyle, View } from "react-native";
import type { FindSurfaceProps } from "./message-surfaces";

export interface ChatFindRowProps {
  rowId: string;
  messageId: string;
  children: ReactNode;
}
export interface FindableTextProps {
  text: string;
  style: StyleProp<TextStyle>;
  /** How the text is drawn while find is not searching it. */
  children: ReactNode;
}
/** Spread onto the renderer; `ref` marks the view whose matches it reports. */
export type AttachedFindSurface = FindSurfaceProps & { ref?: RefObject<View | null> };
