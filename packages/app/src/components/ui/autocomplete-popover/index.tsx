import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MutableRefObject,
  type ReactElement,
  type ReactNode,
} from "react";
import {
  StyleSheet,
  View,
  useWindowDimensions,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { Portal } from "@gorhom/portal";
import { useAnimatedReaction, useAnimatedRef, type AnimatedRef } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import {
  Autocomplete,
  type AutocompleteOption,
  type AutocompleteStatus,
} from "@/components/ui/autocomplete";
import {
  measureFloatingPanelPortalHost,
  useFloatingPanelPortalHostName,
} from "@/components/ui/floating-panel-portal";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { KeyboardTranslateView, useKeyboardAnchor, useKeyboardShift } from "@/keyboard/shift";
import { PopoverFrame } from "./internal/frame";
import type { AnchorAtRest } from "./internal/placement";

interface AutocompletePopoverProps {
  visible: boolean;
  children?: ReactNode;
  anchorStyle?: StyleProp<ViewStyle>;
  /**
   * When supplied, the caller owns the anchor View and this component renders only the portaled
   * popover overlay — letting the caller defer mounting autocomplete until after a switch without
   * unmounting the anchor's children.
   */
  externalAnchorRef?: AnimatedRef<View>;
  onAnchorLayoutRef?: MutableRefObject<(() => void) | null>;
  options: readonly AutocompleteOption[];
  selectedIndex: number;
  onSelect: (option: AutocompleteOption) => void;
  status?: AutocompleteStatus | null;
}

export function useAutocompleteAnchor() {
  "use no memo";
  const anchorRef = useAnimatedRef<View>();
  // The animated ref returns its native handle, which React 19 would call as a ref cleanup.
  const setAnchorElement = useCallback(
    (element: View | null) => {
      anchorRef(element);
    },
    [anchorRef],
  );
  return { anchorRef, setAnchorElement };
}

export function AutocompletePopover({
  visible,
  children,
  anchorStyle,
  externalAnchorRef,
  onAnchorLayoutRef,
  options,
  selectedIndex,
  onSelect,
  status,
}: AutocompletePopoverProps): ReactElement | null {
  "use no memo";
  // React Compiler memoizes effect captures by reading SharedValue.value during render.
  const ownAnchor = useAutocompleteAnchor();
  const anchorRef = externalAnchorRef ?? ownAnchor.anchorRef;
  const setAnchorElement = ownAnchor.setAnchorElement;
  const [anchorAtRest, setAnchorAtRest] = useState<AnchorAtRest | null>(null);
  const windowDimensions = useWindowDimensions();
  const portalHostName = useFloatingPanelPortalHostName();
  const { isMoving } = useKeyboardShift();
  const anchor = useKeyboardAnchor();
  const { measureAtRest } = anchor;
  const measurementGeneration = useRef(0);
  // A retained panel stays mounted while hidden; its anchor cannot be measured until it shows.
  const isPanelActive = useRetainedPanelActive();
  const canMeasure = isPanelActive && visible && (options.length === 0 || selectedIndex >= 0);

  const remeasure = useCallback(() => {
    if (!canMeasure) return;
    const anchorElement = anchorRef.current;
    if (!anchorElement) return;
    const generation = measurementGeneration.current;
    void Promise.all([
      measureAtRest(anchorElement),
      measureFloatingPanelPortalHost(portalHostName),
    ]).then(([anchorRect, hostRect]) => {
      if (generation !== measurementGeneration.current || !anchorRect || !hostRect) {
        return undefined;
      }
      setAnchorAtRest({
        x: anchorRect.x - hostRect.x,
        y: anchorRect.y - hostRect.y,
        width: anchorRect.width,
        height: anchorRect.height,
        hostHeight: hostRect.height,
      });
      return undefined;
    });
  }, [anchorRef, canMeasure, measureAtRest, portalHostName]);

  useEffect(() => {
    measurementGeneration.current += 1;
    if (!canMeasure) {
      setAnchorAtRest(null);
      return;
    }

    remeasure();
    const raf = requestAnimationFrame(remeasure);

    return () => {
      measurementGeneration.current += 1;
      cancelAnimationFrame(raf);
    };
  }, [canMeasure, remeasure, windowDimensions.width, windowDimensions.height]);

  useAnimatedReaction(
    () => isMoving.value,
    (moving, wasMoving) => {
      if (wasMoving && !moving) {
        scheduleOnRN(remeasure);
      }
    },
    [isMoving, remeasure],
  );

  useEffect(() => {
    if (!onAnchorLayoutRef) return;
    onAnchorLayoutRef.current = remeasure;
    return () => {
      if (onAnchorLayoutRef.current === remeasure) {
        onAnchorLayoutRef.current = null;
      }
    };
  }, [onAnchorLayoutRef, remeasure]);

  const portal =
    canMeasure && anchorAtRest ? (
      <Portal hostName={portalHostName}>
        <KeyboardTranslateView
          {...anchor.translation}
          style={StyleSheet.absoluteFill}
          pointerEvents="box-none"
        >
          <PopoverFrame
            anchorRef={anchorRef}
            anchorAtRest={anchorAtRest}
            reservedLift={anchor.reservedLift}
          >
            <Autocomplete
              options={options}
              selectedIndex={selectedIndex}
              onSelect={onSelect}
              status={status}
            />
          </PopoverFrame>
        </KeyboardTranslateView>
      </Portal>
    ) : null;

  if (externalAnchorRef) {
    return portal;
  }

  // The layer covers the host and rides the anchor's keyboard translation; the frame inside it
  // places the popover. A layer that spans the host keeps the popover inside its parent's bounds,
  // which Android hit-testing requires.
  return (
    <View ref={setAnchorElement} onLayout={remeasure} style={anchorStyle} collapsable={false}>
      {children}
      {portal}
    </View>
  );
}
