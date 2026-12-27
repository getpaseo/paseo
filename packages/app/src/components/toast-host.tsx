import {
  FloatingHeaderOverlay,
  useFloatingHeaderOverlayClearance,
} from "@/components/floating-header";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import {
  Platform,
  StyleSheet as NativeStyleSheet,
  Text,
  ToastAndroid,
  View,
  type LayoutChangeEvent,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import Animated, {
  cancelAnimation,
  ReduceMotion,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { SPACING, type Theme } from "@/styles/theme";
import { CONTROL_HEIGHTS, mapLayout } from "@/components/ui/control-geometry";
import { useTranslation } from "react-i18next";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useCommittedKeyGuard } from "@/hooks/use-committed-key-guard";
import { isWeb } from "@/constants/platform";
import AlertTriangle from "lucide-react-native/icons/triangle-alert";
import CheckCircle2 from "lucide-react-native/icons/circle-check";
import Info from "lucide-react-native/icons/info";
import { useViewportSnapshot } from "@/shell-layout/viewport-context";
import { getOverlayRoot, OVERLAY_Z } from "@/lib/overlay-root";
import {
  HEADER_INNER_HEIGHT,
  compactHeaderInnerHeight,
  HEADER_TOP_PADDING_MOBILE,
} from "@/constants/layout";

export type ToastVariant = "default" | "info" | "success" | "warning" | "error";
/**
 * `action` tightens vertical and trailing insets around `size="sm"` pill controls and uses a
 * concentric corner radius (`controlHeight / 2 + inset`) so buttons nest evenly in the shell.
 */
export type ToastLayout = "default" | "action";

export type ToastDismissReason = "dismissed" | "replaced";

export interface ToastShowOptions {
  icon?: ReactNode;
  variant?: ToastVariant;
  layout?: ToastLayout;
  durationMs?: number | null;
  nativeAndroid?: boolean;
  testID?: string;
  /**
   * When the currently shown toast carries the same key, updates it in place (keeping its ID and
   * dismiss timer without firing the previous `onDismiss`).
   */
  updateKey?: object;
  /** Runs once when this toast leaves the screen: timed out, dismissed, or replaced. */
  onDismiss?: (reason?: ToastDismissReason) => void;
}

export interface ToastState {
  id: number;
  updateKey?: object;
  content: ReactNode;
  nativeMessage: string | null;
  icon?: ReactNode;
  variant: ToastVariant;
  layout?: ToastLayout;
  durationMs: number | null;
  testID?: string;
  onDismiss?: (reason?: ToastDismissReason) => void;
}

/** Dismisses the toast it was returned for; a no-op once another toast replaced it. */
export type DismissToast = () => void;

/**
 * Dismisses the toast with this ID, and does nothing once another toast replaced it. Without an
 * ID, it dismisses whichever toast is shown.
 */
export type DismissToastById = (id?: number) => void;

export interface ToastApi {
  show: (content: ReactNode, options?: ToastShowOptions) => DismissToast;
  copied: (label?: string) => void;
  error: (message: string) => void;
  /** Runs `callback` immediately when no toast is shown, or once the current toast clears. */
  whenIdle?: (callback: () => void) => void;
}

type ToastViewportPlacement = "app-shell" | "panel" | "sidebar";

const DEFAULT_DURATION_MS = 2200;
const noopDismiss: DismissToast = () => {};
const TOAST_MAX_WIDTH = 480;
/** How long a toast takes to fade in or out. */
export const TOAST_FADE_MS = 140;
const SIDEBAR_TOAST_INSET = SPACING[2];
const ACTION_TOAST_INSET = SPACING[1.5];

export interface AppShellToastChrome {
  topExtra: number;
  left: number;
  right: number;
}

const ZERO_APP_SHELL_CHROME: AppShellToastChrome = {
  topExtra: 0,
  left: 0,
  right: 0,
};
const appShellChromeEntries: Array<{
  id: symbol;
  chrome: AppShellToastChrome;
}> = [];
const appShellChromeListeners = new Set<() => void>();

function notifyAppShellChromeListeners() {
  for (const listener of appShellChromeListeners) listener();
}

function subscribeAppShellChrome(listener: () => void) {
  appShellChromeListeners.add(listener);
  return () => {
    appShellChromeListeners.delete(listener);
  };
}

function getActiveAppShellChrome(): AppShellToastChrome {
  return appShellChromeEntries.at(-1)?.chrome ?? ZERO_APP_SHELL_CHROME;
}

function upsertAppShellChrome(id: symbol, chrome: AppShellToastChrome): void {
  const existingIndex = appShellChromeEntries.findIndex((entry) => entry.id === id);
  if (existingIndex >= 0) {
    const previous = appShellChromeEntries[existingIndex]!.chrome;
    if (
      previous.topExtra === chrome.topExtra &&
      previous.left === chrome.left &&
      previous.right === chrome.right
    ) {
      return;
    }
    appShellChromeEntries[existingIndex] = { id, chrome };
  } else {
    appShellChromeEntries.push({ id, chrome });
  }
  notifyAppShellChromeListeners();
}

function removeAppShellChrome(id: symbol): void {
  const index = appShellChromeEntries.findIndex((entry) => entry.id === id);
  if (index < 0) return;
  appShellChromeEntries.splice(index, 1);
  notifyAppShellChromeListeners();
}

/**
 * Reports active desktop workspace chrome bounds (header/tab bar height and docked sidebars)
 * so app-shell toasts clear the tab strip and center over the active workspace pane.
 */
export function useRegisterAppShellToastChrome(active: boolean, chrome: AppShellToastChrome): void {
  const idRef = useRef<symbol | null>(null);
  if (idRef.current === null) {
    idRef.current = Symbol("app-shell-toast-chrome");
  }
  const { topExtra, left, right } = chrome;

  useLayoutEffect(() => {
    const id = idRef.current!;
    if (!active) {
      removeAppShellChrome(id);
      return;
    }
    upsertAppShellChrome(id, { topExtra, left, right });
    return () => {
      removeAppShellChrome(id);
    };
  }, [active, left, right, topExtra]);
}

function useAppShellToastChrome(): AppShellToastChrome {
  return useSyncExternalStore(
    subscribeAppShellChrome,
    getActiveAppShellChrome,
    () => ZERO_APP_SHELL_CHROME,
  );
}

/** Where app-wide messages start: under the header and tabs, centered over the active pane. */
function useAppShellPlacement(): { top: number; left: number; right: number } {
  const insets = useSafeAreaInsets();
  const isCompact = useIsCompactFormFactor();
  const { fontScale } = useViewportSnapshot();
  const chrome = useAppShellToastChrome();
  const header = isCompact
    ? HEADER_TOP_PADDING_MOBILE + compactHeaderInnerHeight(fontScale)
    : HEADER_INNER_HEIGHT;
  const gap = chrome.topExtra > 0 ? SPACING[3] : SPACING[2];
  return {
    top: insets.top + header + chrome.topExtra + gap,
    left: SPACING[4] + chrome.left,
    right: SPACING[4] + chrome.right,
  };
}

let appShellSlotHeight = 0;

function setAppShellSlotHeight(height: number): void {
  appShellSlotHeight = height;
  notifyAppShellChromeListeners();
}

/**
 * Holds one control where app-shell toasts start. Toasts move below it for as long as it is
 * mounted, so a message never covers the control.
 */
export function AppShellTopSlot({ height, children }: { height: number; children: ReactNode }) {
  const { top, left, right } = useAppShellPlacement();
  useLayoutEffect(() => {
    setAppShellSlotHeight(height);
    return () => setAppShellSlotHeight(0);
  }, [height]);
  const style = useMemo(
    () => [animatedStyles.topSlot, { top, left, right, height }],
    [height, left, right, top],
  );
  return (
    <View style={style} pointerEvents="box-none">
      {children}
    </View>
  );
}

function useAppShellSlotClearance(): number {
  const height = useSyncExternalStore(
    subscribeAppShellChrome,
    () => appShellSlotHeight,
    () => 0,
  );
  return height > 0 ? height + SPACING[2] : 0;
}
const ACTION_TOAST_RADIUS = mapLayout(
  CONTROL_HEIGHTS.sm,
  (height) => height / 2 + ACTION_TOAST_INSET,
);
const TOAST_FADE_CONFIG = {
  duration: TOAST_FADE_MS,
  reduceMotion: ReduceMotion.System,
} as const;
const ThemedCheckCircle = withUnistyles(CheckCircle2);
const ThemedInfo = withUnistyles(Info);
const ThemedWarning = withUnistyles(AlertTriangle);
const foregroundIcon = (theme: Theme) => ({ color: theme.colors.foreground });
const infoIcon = (theme: Theme) => ({ color: theme.colors.palette.blue[300] });
const successIcon = (theme: Theme) => ({ color: theme.colors.primary });
const warningIcon = (theme: Theme) => ({
  color: theme.colors.palette.amber[500],
});
const errorIcon = (theme: Theme) => ({ color: theme.colors.destructive });

function isInPlaceToastUpdate(current: ToastState | null, updateKey: object | undefined): boolean {
  return updateKey !== undefined && current !== null && current.updateKey === updateKey;
}

function resolveToastDuration(options?: ToastShowOptions): number | null {
  return options?.durationMs === undefined ? DEFAULT_DURATION_MS : options.durationMs;
}

/**
 * @param scopeKey What the toasts are about. When it changes, the visible toast is dropped and
 * `api` is replaced, so work started for the old scope cannot report into the new one.
 */
export function useToastHost(scopeKey = ""): {
  api: ToastApi;
  toast: ToastState | null;
  dismiss: DismissToastById;
} {
  const { t } = useTranslation();
  const [toast, setToastState] = useState<ToastState | null>(null);
  const toastRef = useRef<ToastState | null>(null);
  const idleCallbacksRef = useRef<Array<() => void>>([]);
  const idRef = useRef(0);
  const isScopeShown = useCommittedKeyGuard(scopeKey);

  const flushIdleCallbacks = useCallback(() => {
    if (toastRef.current !== null || idleCallbacksRef.current.length === 0) return;
    for (const callback of idleCallbacksRef.current.splice(0)) {
      callback();
    }
  }, []);

  const setToast = useCallback(
    (next: ToastState | null, options?: { notifyPreviousDismiss?: boolean }) => {
      const previous = toastRef.current;
      if (previous === next) return;
      toastRef.current = next;
      setToastState(next);
      if (options?.notifyPreviousDismiss !== false) {
        previous?.onDismiss?.(next === null ? "dismissed" : "replaced");
      }
      if (next === null) {
        flushIdleCallbacks();
      }
    },
    [flushIdleCallbacks],
  );

  const whenIdle = useCallback((callback: () => void) => {
    if (toastRef.current === null) {
      callback();
      return;
    }
    idleCallbacksRef.current.push(callback);
  }, []);

  const dismiss = useCallback<DismissToastById>(
    (id) => {
      if (id === undefined || toastRef.current?.id === id) setToast(null);
    },
    [setToast],
  );

  // The cleanup drops the toast of the scope being left.
  useLayoutEffect(() => {
    return () => {
      idleCallbacksRef.current = [];
      setToast(null, { notifyPreviousDismiss: false });
    };
  }, [scopeKey, setToast]);

  const show = useCallback(
    (content: ReactNode, options?: ToastShowOptions): DismissToast => {
      if (!isScopeShown()) {
        return noopDismiss;
      }
      const nativeMessage = typeof content === "string" ? content.trim() : null;
      if (!content || nativeMessage === "") {
        return noopDismiss;
      }

      const variant = options?.variant ?? "default";
      const durationMs = resolveToastDuration(options);

      if (Platform.OS === "android" && options?.nativeAndroid && nativeMessage) {
        const duration =
          durationMs !== null && durationMs <= 2500 ? ToastAndroid.SHORT : ToastAndroid.LONG;
        ToastAndroid.showWithGravity(nativeMessage, duration, ToastAndroid.TOP);
        return noopDismiss;
      }

      const inPlace = isInPlaceToastUpdate(toastRef.current, options?.updateKey);
      const id = inPlace ? toastRef.current!.id : (idRef.current += 1);
      setToast(
        {
          id,
          updateKey: options?.updateKey,
          content,
          nativeMessage,
          icon: options?.icon,
          variant,
          layout: options?.layout,
          durationMs,
          testID: options?.testID,
          onDismiss: options?.onDismiss,
        },
        { notifyPreviousDismiss: !inPlace },
      );
      return () => dismiss(id);
    },
    [dismiss, isScopeShown, setToast],
  );

  const api = useMemo<ToastApi>(
    () => ({
      show,
      copied: (label?: string) =>
        show(label ? t("common.states.copiedLabel", { label }) : t("common.states.copied"), {
          variant: "success",
          icon: <ThemedCheckCircle size={18} uniProps={foregroundIcon} />,
        }),
      error: (message: string) => show(message, { variant: "error", durationMs: 3200 }),
      whenIdle,
    }),
    [show, t, whenIdle],
  );

  return { api, toast, dismiss };
}

export function ToastViewport({
  toast,
  persistentToast = null,
  onDismiss,
  placement = "app-shell",
  onBottomCoverageChange,
}: {
  toast: ToastState | null;
  /** Sidebar placement: persistent bar (such as select mode) that stays visible below transient toasts. */
  persistentToast?: ToastState | null;
  /** Called with the ID of the toast that timed out. */
  onDismiss: (id: number) => void;
  placement?: ToastViewportPlacement;
  /** Sidebar placement: reports the distance from the region's bottom edge to the toast's top. */
  onBottomCoverageChange?: (coverage: number) => void;
}) {
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dismissDeadlineRef = useRef<number | null>(null);
  const remainingDurationRef = useRef(0);

  const clearTimer = useCallback(() => {
    if (timeoutRef.current) {
      clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
    }
  }, []);

  const scheduleDismiss = useCallback(
    (id: number, durationMs: number | null) => {
      clearTimer();
      if (durationMs === null) {
        remainingDurationRef.current = 0;
        dismissDeadlineRef.current = null;
        return;
      }
      const nextDurationMs = Math.max(0, durationMs);
      remainingDurationRef.current = nextDurationMs;
      dismissDeadlineRef.current = Date.now() + nextDurationMs;
      // A replacing toast is in the host before this viewport renders it and reschedules, so the
      // timer names its own toast rather than dismissing whichever one is current.
      timeoutRef.current = setTimeout(() => {
        onDismiss(id);
      }, nextDurationMs);
    },
    [onDismiss, clearTimer],
  );

  const pauseDismiss = useCallback(() => {
    if (dismissDeadlineRef.current !== null) {
      remainingDurationRef.current = Math.max(0, dismissDeadlineRef.current - Date.now());
    }
    dismissDeadlineRef.current = null;
    clearTimer();
  }, [clearTimer]);

  const resumeDismiss = useCallback(() => {
    if (!toast || toast.durationMs === null) {
      return;
    }
    scheduleDismiss(toast.id, remainingDurationRef.current || toast.durationMs);
  }, [scheduleDismiss, toast]);

  const toastId = toast?.id;
  const durationMs = toast?.durationMs ?? null;
  useEffect(() => {
    if (toastId === undefined) return;
    scheduleDismiss(toastId, durationMs);
    return clearTimer;
  }, [clearTimer, durationMs, scheduleDismiss, toastId]);

  const handleSidebarLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const height = event.nativeEvent.layout.height;
      if (height > 0) {
        onBottomCoverageChange?.(height + SIDEBAR_TOAST_INSET);
      }
    },
    [onBottomCoverageChange],
  );

  const panelClearance = useFloatingHeaderOverlayClearance();
  const appShell = useAppShellPlacement();
  const slotClearance = useAppShellSlotClearance();

  const containerStyle = useMemo(
    () => [
      animatedStyles.container,
      placement === "app-shell"
        ? { top: appShell.top + slotClearance, left: appShell.left, right: appShell.right }
        : { top: panelClearance + SPACING[3] },
    ],
    [appShell.left, appShell.right, appShell.top, panelClearance, placement, slotClearance],
  );

  if (placement === "sidebar") {
    return (
      <View
        style={animatedStyles.sidebarContainer}
        pointerEvents="box-none"
        collapsable={false}
        onLayout={handleSidebarLayout}
      >
        <FadingToastSlot
          toast={toast}
          style={animatedStyles.sidebarWidthBoundary}
          onPointerEnter={pauseDismiss}
          onPointerLeave={resumeDismiss}
        />
        <FadingToastSlot
          toast={persistentToast}
          style={animatedStyles.sidebarWidthBoundary}
          onPointerEnter={noopDismiss}
          onPointerLeave={noopDismiss}
        />
      </View>
    );
  }

  const content = (
    <FadingToastSlot
      toast={toast}
      style={containerStyle}
      boundaryStyle={styles.widthBoundary}
      onPointerEnter={pauseDismiss}
      onPointerLeave={resumeDismiss}
    />
  );

  if (placement === "app-shell" && isWeb && typeof document !== "undefined") {
    return createPortal(content, getOverlayRoot());
  }

  return placement === "panel" ? <FloatingHeaderOverlay>{content}</FloatingHeaderOverlay> : content;
}

/**
 * Owns a single toast slot's opacity fade without Reanimated layout `entering`/`exiting`.
 *
 * Keeping the toast mounted in Yoga layout until `opacity` reaches 0 prevents bottom-anchored
 * containers (such as the sidebar stack) from collapsing on the first dismiss frame while Android
 * and iOS Fabric still paint the retained child, and keeps web and native on the same retention
 * path instead of web's DOM-clone exit shim.
 */
function FadingToastSlot({
  toast,
  style,
  boundaryStyle,
  onPointerEnter,
  onPointerLeave,
}: {
  toast: ToastState | null;
  /** Plain RN / `NativeStyleSheet` style for the animated wrapper (never Unistyles). */
  style: StyleProp<ViewStyle>;
  boundaryStyle?: StyleProp<ViewStyle>;
  onPointerEnter: () => void;
  onPointerLeave: () => void;
}) {
  const [renderedToast, setRenderedToast] = useState<ToastState | null>(toast);
  if (toast !== null && renderedToast !== toast) {
    setRenderedToast(toast);
  }

  const clearRendered = useCallback(() => {
    setRenderedToast(null);
  }, []);

  if (!renderedToast) return null;

  return (
    <FadingToastSurface
      toast={renderedToast}
      visible={toast !== null}
      style={style}
      boundaryStyle={boundaryStyle}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onExited={clearRendered}
    />
  );
}

/**
 * Always renders `<Animated.View>` on every render so Reanimated's `useAnimatedStyle` attaches its
 * view descriptor in the same commit it mounts (mounting `Animated.View` conditionally after
 * `useAnimatedStyle` leaves web opacity stuck on its initial frame).
 */
function FadingToastSurface({
  toast,
  visible,
  style,
  boundaryStyle,
  onPointerEnter,
  onPointerLeave,
  onExited,
}: {
  toast: ToastState;
  visible: boolean;
  style: StyleProp<ViewStyle>;
  boundaryStyle?: StyleProp<ViewStyle>;
  onPointerEnter: () => void;
  onPointerLeave: () => void;
  onExited: () => void;
}) {
  const opacity = useSharedValue(0);
  const exitTokenRef = useRef(0);

  const finishExit = useCallback(
    (token: number) => {
      if (exitTokenRef.current !== token) return;
      onExited();
    },
    [onExited],
  );

  useLayoutEffect(() => {
    if (visible) {
      exitTokenRef.current += 1;
      opacity.value = withTiming(1, TOAST_FADE_CONFIG);
      return;
    }

    const token = exitTokenRef.current + 1;
    exitTokenRef.current = token;
    opacity.value = withTiming(0, TOAST_FADE_CONFIG, (finished) => {
      if (finished) scheduleOnRN(finishExit, token);
    });
  }, [finishExit, opacity, visible]);

  useEffect(
    () => () => {
      exitTokenRef.current += 1;
      cancelAnimation(opacity);
    },
    [opacity],
  );

  const fadeStyle = useAnimatedStyle(() => ({ opacity: opacity.value }), [opacity]);

  const isExiting = !visible;
  const surface = (
    <View
      style={animatedStyles.surface}
      testID={toast.testID ?? "app-toast"}
      accessibilityRole="alert"
    >
      <ToastCard
        toast={toast}
        onPointerEnter={isExiting ? noopDismiss : onPointerEnter}
        onPointerLeave={isExiting ? noopDismiss : onPointerLeave}
      />
    </View>
  );

  return (
    <Animated.View
      style={[style, fadeStyle]}
      pointerEvents={isExiting ? "none" : "box-none"}
      aria-hidden={isExiting}
      importantForAccessibility={isExiting ? "no-hide-descendants" : "auto"}
      collapsable={false}
    >
      {boundaryStyle ? (
        <View style={boundaryStyle} pointerEvents="box-none" collapsable={false}>
          {surface}
        </View>
      ) : (
        surface
      )}
    </Animated.View>
  );
}

function ToastCard({
  toast,
  onPointerEnter,
  onPointerLeave,
}: {
  toast: ToastState;
  onPointerEnter: () => void;
  onPointerLeave: () => void;
}) {
  let defaultIcon: ReactNode = null;
  if (toast.variant === "info") {
    defaultIcon = <ThemedInfo size={18} uniProps={infoIcon} />;
  } else if (toast.variant === "success") {
    defaultIcon = <ThemedCheckCircle size={18} uniProps={successIcon} />;
  } else if (toast.variant === "warning") {
    defaultIcon = <ThemedWarning size={18} uniProps={warningIcon} />;
  } else if (toast.variant === "error") {
    defaultIcon = <ThemedWarning size={18} uniProps={errorIcon} />;
  }
  const icon = toast.icon ?? defaultIcon;

  return (
    <View
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      style={[
        styles.toast,
        toast.layout === "action" ? styles.toastAction : null,
        toast.variant === "info" ? styles.toastInfo : null,
        toast.variant === "warning" ? styles.toastWarning : null,
        toast.variant === "error" ? styles.toastError : null,
      ]}
    >
      {icon ? <View style={styles.iconSlot}>{icon}</View> : null}
      {typeof toast.content === "string" ? (
        <Text testID="app-toast-message" style={styles.message}>
          {toast.content}
        </Text>
      ) : (
        <View testID="app-toast-message" style={styles.contentSlot}>
          {toast.content}
        </View>
      )}
    </View>
  );
}

const animatedStyles = NativeStyleSheet.create({
  container: {
    position: "absolute",
    left: SPACING[4],
    right: SPACING[4],
    zIndex: OVERLAY_Z.toast,
    alignItems: "center",
  },
  topSlot: {
    position: "absolute",
    zIndex: OVERLAY_Z.floating,
    alignItems: "center",
  },
  sidebarContainer: {
    position: "absolute",
    left: SIDEBAR_TOAST_INSET,
    right: SIDEBAR_TOAST_INSET,
    bottom: SIDEBAR_TOAST_INSET,
    zIndex: OVERLAY_Z.toast,
    alignItems: "center",
    gap: SIDEBAR_TOAST_INSET,
  },
  sidebarWidthBoundary: {
    width: "100%",
    alignItems: "center",
  },
  surface: { alignSelf: "center", maxWidth: "100%" },
});

const styles = StyleSheet.create((theme) => ({
  widthBoundary: {
    width: "92%",
    maxWidth: TOAST_MAX_WIDTH,
    alignItems: "center",
  },
  toast: {
    alignSelf: "center",
    maxWidth: "100%",
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    backgroundColor: theme.colors.surface0,
    borderRadius: theme.borderRadius["2xl"],
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    paddingVertical: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    ...theme.shadow.md,
  },
  toastAction: {
    borderRadius: ACTION_TOAST_RADIUS,
    paddingVertical: theme.spacing[1.5],
    paddingLeft: theme.spacing[3.5],
    paddingRight: theme.spacing[1.5],
  },
  toastInfo: {
    borderColor: theme.colors.palette.blue[300],
  },
  toastWarning: {
    borderColor: theme.colors.palette.amber[500],
  },
  toastError: {
    borderColor: theme.colors.destructive,
  },
  iconSlot: {
    alignItems: "center",
    justifyContent: "center",
  },
  contentSlot: {
    flexShrink: 1,
    minWidth: 0,
  },
  message: {
    flexShrink: 1,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
  },
}));
