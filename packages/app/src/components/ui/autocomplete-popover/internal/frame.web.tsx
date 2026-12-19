import { useLayoutEffect, useRef, useState, type ReactElement } from "react";
import { flushSync } from "react-dom";
import { View } from "react-native";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  alignWithin,
  placeAboveAnchor,
  placeAlongAnchor,
  type AnchorAtRest,
  type PopoverFrameProps,
} from "./placement";

type AnchorRect = Omit<AnchorAtRest, "height">;

function rectWithin(
  anchor: HTMLElement,
  host: HTMLElement,
  measureAlignX: PopoverFrameProps["measureAlignX"],
): AnchorRect {
  const anchorRect = anchor.getBoundingClientRect();
  const hostRect = host.getBoundingClientRect();
  return {
    x: anchorRect.x - hostRect.x,
    y: anchorRect.y - hostRect.y,
    width: anchorRect.width,
    hostHeight: hostRect.height,
    alignAt: alignWithin(anchorRect.x, measureAlignX?.()),
  };
}

function isSameAnchor(a: AnchorRect, b: AnchorRect): boolean {
  return (
    a.x === b.x &&
    a.y === b.y &&
    a.width === b.width &&
    a.hostHeight === b.hostHeight &&
    a.alignAt === b.alignAt
  );
}

/**
 * The composer resizes as its text wraps and as the window resizes, and it moves without resizing
 * when a sidebar opens or closes in a window wide enough that the composer is at its maximum width.
 * Only the composer's ancestors resize then, so the observer watches the whole chain. ResizeObserver
 * callbacks run after layout and before paint, so committing the new placement synchronously there
 * paints the popover against the composer's new rect in the same frame. The point the rows line up
 * with is read again with each rect, since a resize can rewrap the text that holds it. Typing can
 * rewrap that text without resizing anything, once the composer stops growing and scrolls, so an
 * edit inside the composer reads it again too when the rows line up with a point.
 */
export function PopoverFrame({
  anchorRef,
  anchorAtRest,
  measureAlignX,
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

  useLayoutEffect(() => {
    const anchorElement = anchorRef.current as unknown as HTMLElement | null;
    // The frame's parent is the portal layer, which covers the host.
    const host = (frameRef.current as unknown as HTMLElement | null)?.parentElement;
    if (!anchorElement || !host) return undefined;
    setAnchor(rectWithin(anchorElement, host, measureAlignX));
    // An edit that moves nothing leaves the state as it is, so it renders nothing.
    const remeasure = () => {
      const measured = rectWithin(anchorElement, host, measureAlignX);
      flushSync(() =>
        setAnchor((current) => (isSameAnchor(current, measured) ? current : measured)),
      );
    };
    const resizes = new ResizeObserver(remeasure);
    for (
      let element: HTMLElement | null = anchorElement;
      element;
      element = element.parentElement
    ) {
      resizes.observe(element);
    }
    resizes.observe(host);
    // Without a point to line up with, an edit moves nothing that a resize does not.
    const edits = new MutationObserver(remeasure);
    if (measureAlignX) {
      edits.observe(anchorElement, { subtree: true, childList: true, characterData: true });
    }
    return () => {
      resizes.disconnect();
      edits.disconnect();
    };
  }, [anchorAtRest, anchorRef, measureAlignX]);

  const style = inlineUnistylesStyle({
    position: "absolute" as const,
    ...placeAlongAnchor({
      anchorX: anchor.x,
      anchorWidth: anchor.width,
      alignAt: anchor.alignAt,
    }),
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
