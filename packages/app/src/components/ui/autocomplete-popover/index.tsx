import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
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

interface AutocompleteAnchorContextValue {
  anchorRef: AnimatedRef<View>;
  subscribeLayout: (listener: () => void) => () => void;
}

const AutocompleteAnchorContext = createContext<AutocompleteAnchorContextValue | null>(null);

interface AutocompleteAnchorProps {
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
}

/**
 * Stable non-collapsible anchor view shared with a nested `AutocompletePopoverOverlay`. Keeping
 * the anchor outside deferred subtrees lets callers defer autocomplete hooks until focus or reveal
 * without remounting the anchored input.
 */
export function AutocompleteAnchor({ style, children }: AutocompleteAnchorProps): ReactElement {
  "use no memo";
  const anchorRef = useAnimatedRef<View>();
  const layoutListenersRef = useRef<Set<() => void>>(new Set());
  // The animated ref returns its native handle, which React 19 would call as a ref cleanup.
  const setAnchorElement = useCallback(
    (element: View | null) => {
      anchorRef(element);
    },
    [anchorRef],
  );
  const handleLayout = useCallback(() => {
    for (const listener of layoutListenersRef.current) {
      listener();
    }
  }, []);
  const subscribeLayout = useCallback((listener: () => void) => {
    layoutListenersRef.current.add(listener);
    return () => {
      layoutListenersRef.current.delete(listener);
    };
  }, []);
  const contextValue = useMemo<AutocompleteAnchorContextValue>(
    () => ({ anchorRef, subscribeLayout }),
    [anchorRef, subscribeLayout],
  );

  // The layer covers the host and rides the anchor's keyboard translation; the frame inside it
  // places the popover. A layer that spans the host keeps the popover inside its parent's bounds,
  // which Android hit-testing requires.
  return (
    <AutocompleteAnchorContext.Provider value={contextValue}>
      <View ref={setAnchorElement} onLayout={handleLayout} style={style} collapsable={false}>
        {children}
      </View>
    </AutocompleteAnchorContext.Provider>
  );
}

export interface AutocompletePopoverOverlayProps {
  visible: boolean;
  options: readonly AutocompleteOption[];
  selectedIndex: number;
  onSelect: (option: AutocompleteOption) => void;
  status?: AutocompleteStatus | null;
}

/** Portaled autocomplete popover anchored to the enclosing `AutocompleteAnchor`. */
export function AutocompletePopoverOverlay({
  visible,
  options,
  selectedIndex,
  onSelect,
  status,
}: AutocompletePopoverOverlayProps): ReactElement | null {
  "use no memo";
  // React Compiler memoizes effect captures by reading SharedValue.value during render.
  const anchorContext = useContext(AutocompleteAnchorContext);
  if (!anchorContext) {
    throw new Error("AutocompletePopoverOverlay must be rendered inside AutocompleteAnchor");
  }
  const { anchorRef, subscribeLayout } = anchorContext;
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

  useEffect(() => subscribeLayout(remeasure), [remeasure, subscribeLayout]);

  if (!canMeasure || !anchorAtRest) {
    return null;
  }

  return (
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
  );
}

interface AutocompletePopoverProps extends AutocompletePopoverOverlayProps {
  children: ReactNode;
  anchorStyle?: StyleProp<ViewStyle>;
}

export function AutocompletePopover({
  children,
  anchorStyle,
  ...overlayProps
}: AutocompletePopoverProps): ReactElement {
  return (
    <AutocompleteAnchor style={anchorStyle}>
      {children}
      <AutocompletePopoverOverlay {...overlayProps} />
    </AutocompleteAnchor>
  );
}
