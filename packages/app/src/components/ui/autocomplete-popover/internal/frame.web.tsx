import { useCallback, useLayoutEffect, useRef, useState, type ReactElement } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useAnchorLayoutObserver } from "@/components/ui/anchor";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import { placeAboveAnchor, type AnchorAtRest, type PopoverFrameProps } from "./placement";

type AnchorRect = Omit<AnchorAtRest, "height">;

function rectWithin(anchor: HTMLElement, host: HTMLElement): AnchorRect {
  const anchorRect = anchor.getBoundingClientRect();
  const hostRect = host.getBoundingClientRect();
  return {
    x: anchorRect.x - hostRect.x,
    y: anchorRect.y - hostRect.y,
    width: anchorRect.width,
    hostHeight: hostRect.height,
  };
}

function isSameAnchorRect(current: AnchorRect, next: AnchorRect): boolean {
  return (
    current.x === next.x &&
    current.y === next.y &&
    current.width === next.width &&
    current.hostHeight === next.hostHeight
  );
}

/**
 * The composer moves as its text wraps, sidebars toggle or resize, and the window resizes.
 * `useAnchorLayoutObserver` with `sync: true` runs after layout and before paint, so the popover
 * repaints against the composer's new rect in the same frame.
 */
export function PopoverFrame({
  anchorRef,
  anchorAtRest,
  reservedLift,
  children,
}: PopoverFrameProps): ReactElement {
  "use no memo";
  // React Compiler memoizes effect captures by reading SharedValue.value during render.
  // The frame renders in the portal host, so these are the host's insets, not the composer's: a
  // host against the window's top edge keeps the popover below the status bar.
  const topInset = useSafeAreaInsets().top;
  const frameRef = useRef<View>(null);
  const [anchor, setAnchor] = useState<AnchorRect>(anchorAtRest);

  const syncAnchor = useCallback(() => {
    const anchorElement = anchorRef.current as unknown as HTMLElement | null;
    // The frame's parent is the portal layer, which covers the host.
    const host = (frameRef.current as unknown as HTMLElement | null)?.parentElement;
    if (!anchorElement || !host) return;
    const next = rectWithin(anchorElement, host);
    setAnchor((current) => (isSameAnchorRect(current, next) ? current : next));
  }, [anchorRef]);

  useLayoutEffect(syncAnchor, [anchorAtRest, syncAnchor]);

  useAnchorLayoutObserver({
    enabled: true,
    anchorRef,
    hostRef: frameRef,
    onLayoutChange: syncAnchor,
    sync: true,
  });

  const style = inlineUnistylesStyle({
    position: "absolute" as const,
    left: anchor.x,
    width: anchor.width,
    ...placeAboveAnchor({
      anchorTop: anchor.y,
      hostHeight: anchor.hostHeight,
      reservedLift: reservedLift.value,
      topInset,
    }),
  });

  return (
    <View ref={frameRef} testID="composer-autocomplete-popover" style={style}>
      {children}
    </View>
  );
}
