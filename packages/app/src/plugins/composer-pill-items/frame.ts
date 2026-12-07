import { createContext, useContext } from "react";
import type { View } from "react-native";

/** What the host tells `ComposerPill` about the composer pill item it renders in. */
export interface ComposerPillItemFrame {
  title: string;
  testID: string;
  popoverOpen: boolean;
  isAnchoredTo: (node: View | null) => boolean;
  /** A pill calls this before its `onPress`, so a popover that press opens anchors to it. */
  anchorTo: (node: View | null) => void;
  /** Pills offer themselves on mount, so a popover opened without a press anchors to a pill. */
  offerAnchor: (node: View | null) => void;
  releaseAnchor: (node: View | null) => void;
}

export const ComposerPillItemFrameContext = createContext<ComposerPillItemFrame | null>(null);

export function useComposerPillItemFrame(): ComposerPillItemFrame | null {
  return useContext(ComposerPillItemFrameContext);
}
