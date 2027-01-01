import { useEffect, useRef, type ReactNode } from "react";
import { View, type ViewProps } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  forwardGpuiKeyEvent,
  subscribeHardwareKeyboardKeyActivationSuppression,
  subscribeHardwareKeyboardTabSuppression,
  type GpuiKeyEvent,
  type KeyActivationSuppression,
  type TabNavigationSuppression,
} from "./sources/hardware.gpui";
import {
  useGpuiDesktopWindow,
  type GpuiDesktopWindowHandle as SharedGpuiDesktopWindowHandle,
} from "./gpui-desktop-window";

type GpuiKeyHandler = (event: { nativeEvent: GpuiKeyEvent }) => void;

export type GpuiDesktopWindowHandle = Pick<
  SharedGpuiDesktopWindowHandle,
  "suppressTabNavigation" | "suppressKeyActivation" | "setFocusRingColor"
>;

function bindRefCountedSuppression<T>(
  subscribe: (listener: (next: T) => void) => () => void,
  isActive: (next: T) => boolean,
  acquire: (next: T) => { remove(): void },
): () => void {
  let active: { remove(): void } | null = null;

  const unsubscribe = subscribe((next) => {
    const previous = active;
    active = isActive(next) ? acquire(next) : null;
    previous?.remove();
  });

  return () => {
    unsubscribe();
    active?.remove();
    active = null;
  };
}

/**
 * Mirrors Tab / Shift+Tab suppression changes onto one window's ref-counted
 * native suppression API. Acquires the replacement subscription before removing
 * the previous one so a direction that remains suppressed never drops to zero.
 */
export function bindTabNavigationSuppression(
  window: Pick<GpuiDesktopWindowHandle, "suppressTabNavigation">,
  subscribe: (listener: (next: TabNavigationSuppression) => void) => () => void,
): () => void {
  return bindRefCountedSuppression(
    subscribe,
    (next) => next.tab || next.shiftTab,
    (next) => window.suppressTabNavigation(next),
  );
}

/**
 * Mirrors Enter / Space activation suppression changes onto one window's
 * ref-counted native suppression API. Acquires the replacement subscription
 * before removing the previous one so an active overlay never drops to zero.
 */
export function bindKeyActivationSuppression(
  window: Pick<GpuiDesktopWindowHandle, "suppressKeyActivation">,
  subscribe: (listener: (next: KeyActivationSuppression) => void) => () => void,
): () => void {
  return bindRefCountedSuppression(
    subscribe,
    (next) => next.enter || next.space,
    (next) => window.suppressKeyActivation(next),
  );
}

/** Forwards the active theme's focus ring color to one GPUI window. */
export function syncWindowFocusRingColor(
  window: Pick<GpuiDesktopWindowHandle, "setFocusRingColor">,
  color: string | null,
): Promise<void> {
  return window.setFocusRingColor(color).catch(() => {});
}

// Keep theme subscription in a leaf component so theme changes never re-render the router tree.
function FocusRingColorSink({
  windowHandle,
  ringColor = null,
}: {
  windowHandle: Pick<GpuiDesktopWindowHandle, "setFocusRingColor">;
  ringColor?: string | null;
}): null {
  useEffect(() => {
    void syncWindowFocusRingColor(windowHandle, ringColor);
  }, [windowHandle, ringColor]);
  return null;
}

export const GpuiWindowFocusRingSync = withUnistyles(FocusRingColorSink, (theme) => ({
  ringColor: theme?.colors?.ring ?? null,
}));

function GpuiWindowSync(): ReactNode {
  const windowHandle = useGpuiDesktopWindow();
  useEffect(() => {
    if (!windowHandle) return;
    return bindTabNavigationSuppression(windowHandle, subscribeHardwareKeyboardTabSuppression);
  }, [windowHandle]);
  useEffect(() => {
    if (!windowHandle) return;
    return bindKeyActivationSuppression(
      windowHandle,
      subscribeHardwareKeyboardKeyActivationSuppression,
    );
  }, [windowHandle]);
  return windowHandle ? <GpuiWindowFocusRingSync windowHandle={windowHandle} /> : null;
}

// GPUI's desktop View props, which React Native's own types do not list.
const keyHandlers = {
  onKeyDown: (event) => forwardGpuiKeyEvent(event.nativeEvent, "down"),
  onKeyUp: (event) => forwardGpuiKeyEvent(event.nativeEvent, "up"),
} satisfies Record<"onKeyDown" | "onKeyUp", GpuiKeyHandler> as ViewProps;

/**
 * GPUI sends a key press only to the focused view, and it bubbles to this root,
 * so the shortcut pipeline hears every press made in the window. The root is
 * focusable so a press still lands here when nothing inside it has focus: a
 * click on an unfocusable area focuses the root, the root takes focus at
 * launch, and the runtime returns focus here when the focused view unmounts.
 * The root stays out of Tab order, so Tab only visits the controls inside it.
 */
export function KeyboardRoot({ children }: { children: ReactNode }): ReactNode {
  const rootRef = useRef<View>(null);
  useEffect(() => {
    rootRef.current?.focus();
  }, []);
  return (
    <View
      ref={rootRef}
      focusable
      accessibilityRespondsToUserInteraction={false}
      style={styles.root}
      {...keyHandlers}
    >
      <GpuiWindowSync />
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  // An explicit zero outline suppresses the built-in focus ring.
  root: { flex: 1, outlineWidth: 0, outlineColor: "transparent" },
});
