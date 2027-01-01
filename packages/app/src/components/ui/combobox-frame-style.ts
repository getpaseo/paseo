import type { StyleProp, ViewStyle } from "react-native";

export interface DesktopFrameStyleInput {
  desktopMinWidth: number | undefined;
  desktopLockWidth: boolean;
  referenceWidth: number | null;
  desktopFixedHeight: number | undefined;
  desktopPositionStyle: StyleProp<ViewStyle>;
  shouldHideDesktopContent: boolean;
  availableHeight: number | undefined;
}

export function resolveIsDesktopAboveSearch(input: {
  isMobile: boolean;
  usesDesktopComboboxPlacement: boolean;
  effectiveOptionsPosition: "below-search" | "above-search";
}): boolean {
  return (
    !input.isMobile &&
    input.usesDesktopComboboxPlacement &&
    input.effectiveOptionsPosition === "above-search"
  );
}

type ComboboxDesktopPlacement = "top-start" | "bottom-start" | "bottom-end";

export function resolveDesktopFloatingPlacement(input: {
  usesDesktopComboboxPlacement: boolean;
  desktopPlacement: ComboboxDesktopPlacement;
}): ComboboxDesktopPlacement {
  return input.usesDesktopComboboxPlacement ? input.desktopPlacement : "bottom-start";
}

export function shouldUseMeasuredTopStart(input: {
  isDesktopAboveSearch: boolean;
  usesDesktopComboboxPlacement: boolean;
  isMobile: boolean;
  desktopPlacement: ComboboxDesktopPlacement;
  referenceTop: number | null;
  referenceLeft: number | null;
  desktopContentWidth: number | null;
}): boolean {
  return (
    !input.isDesktopAboveSearch &&
    input.usesDesktopComboboxPlacement &&
    !input.isMobile &&
    input.desktopPlacement === "top-start" &&
    input.referenceTop !== null &&
    input.referenceLeft !== null &&
    input.desktopContentWidth !== null
  );
}

function resolveFixedHeight(
  desktopFixedHeight: number | undefined,
  availableHeight: number | undefined,
): number | null {
  if (desktopFixedHeight == null) return null;
  if (typeof availableHeight === "number") {
    return Math.min(availableHeight, desktopFixedHeight);
  }
  return desktopFixedHeight;
}

export function buildDesktopFrameStyle(input: DesktopFrameStyleInput): StyleProp<ViewStyle> {
  const {
    desktopMinWidth,
    desktopLockWidth,
    referenceWidth,
    desktopFixedHeight,
    desktopPositionStyle,
    shouldHideDesktopContent,
    availableHeight,
  } = input;
  const resolvedFixedHeight = resolveFixedHeight(desktopFixedHeight, availableHeight);
  const fixedHeightStyle =
    resolvedFixedHeight != null
      ? { minHeight: resolvedFixedHeight, maxHeight: resolvedFixedHeight }
      : null;
  const hiddenStyle = shouldHideDesktopContent ? { opacity: 0 } : null;
  const availableHeightStyle =
    resolvedFixedHeight == null && typeof availableHeight === "number"
      ? { maxHeight: Math.min(availableHeight, 400) }
      : null;
  const floor = Math.max(desktopMinWidth ?? 0, referenceWidth ?? 200);
  const widthStyle = desktopLockWidth
    ? { width: floor, minWidth: floor, maxWidth: floor }
    : { minWidth: floor, maxWidth: Math.max(400, floor) };
  return [
    {
      position: "absolute" as const,
      ...widthStyle,
    },
    fixedHeightStyle,
    desktopPositionStyle,
    hiddenStyle,
    availableHeightStyle,
  ];
}
