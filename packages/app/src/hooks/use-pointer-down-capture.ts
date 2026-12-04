import type { RefObject } from "react";
import type { View } from "react-native";

/** Native layouts never show workspaces side by side, so there is nothing to capture. */
export function usePointerDownCapture(
  _ref: RefObject<View | null>,
  _onPointerDown: (() => void) | null,
): void {}
