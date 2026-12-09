import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { EdgeInsets } from "react-native-safe-area-context";
import { isWeb } from "@/constants/platform";
import {
  DEFAULT_SIDEBAR_WIDTH,
  usePanelStore,
  type LeftSidebarPresentation,
  type MobilePanelView,
} from "@/stores/panel-store";
import type { DesktopDivisionLayout } from "@/window-layout/model";
import { solveShellLayout } from "./solver";
import type {
  ActiveShellOverlay,
  CenterChromeGeometry,
  CenterRegionGeometry,
  LeadingRegionGeometry,
  ShellChromeCornersLayout,
  ShellIntent,
  ShellLayout,
  TrailingRegionGeometry,
  ViewportSnapshot,
} from "./types";
import {
  readFallbackViewportSnapshot,
  subscribeFallbackViewport,
  useViewportSnapshot,
} from "./viewport-context";

const ShellLayoutContext = createContext<ShellLayout | null>(null);
const LeadingRegionContext = createContext<LeadingRegionGeometry | null>(null);
const LeadingPresentationContext = createContext<LeftSidebarPresentation | null>(null);
const CenterRegionContext = createContext<CenterRegionGeometry | null>(null);
const CenterChromeContext = createContext<CenterChromeGeometry | null>(null);
const TrailingRegionContext = createContext<TrailingRegionGeometry | null>(null);
const ShellChromeCornersContext = createContext<ShellChromeCornersLayout | null>(null);

interface LeadingResizeStore {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => boolean;
  setActive: (input: { active: boolean }) => void;
}

function createLeadingResizeStore(): LeadingResizeStore {
  let active = false;
  const listeners = new Set<() => void>();
  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => active,
    setActive: ({ active: next }) => {
      if (active === next) return;
      active = next;
      for (const listener of listeners) {
        listener();
      }
    },
  };
}

const NOOP_SET_LEADING_RESIZE_ACTIVE = (_input: { active: boolean }): void => {};
const FALLBACK_LEADING_RESIZE_SNAPSHOT = (): boolean => false;
const LeadingResizeStoreContext = createContext<LeadingResizeStore | null>(null);

const DEFAULT_FALLBACK_INTENT: ShellIntent = {
  chromeEnabled: true,
  focusMode: false,
  leadingWantedDocked: false,
  leadingPreferredWidth: DEFAULT_SIDEBAR_WIDTH,
  trailingWantedOpen: false,
  trailingPreferredWidth: 320,
  trailingMinWidth: 240,
  centerMinWidth: 0,
  activeOverlay: "none",
  leadingSuspended: false,
  leadingSuspendedVisible: false,
  floatingHeaderEligible: false,
  hasTopLeftWindowControls: false,
  leadingUsageItemShown: false,
  consumesWideTopInset: isWeb,
};

export function mobilePanelTargetToShellOverlay(target: MobilePanelView): ActiveShellOverlay {
  if (target === "agent-list") return "leading";
  if (target === "file-explorer") return "trailing";
  return "none";
}

function areInsetsEqual(a: Readonly<EdgeInsets>, b: Readonly<EdgeInsets>): boolean {
  return a.top === b.top && a.right === b.right && a.bottom === b.bottom && a.left === b.left;
}

function areStringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function areLeadingRegionsEqual(a: LeadingRegionGeometry, b: LeadingRegionGeometry): boolean {
  return (
    a.placement === b.placement &&
    a.visible === b.visible &&
    a.interactive === b.interactive &&
    a.width === b.width &&
    a.height === b.height &&
    a.resizable === b.resizable &&
    a.suspended === b.suspended &&
    a.footerRowWidth === b.footerRowWidth &&
    areInsetsEqual(a.insets, b.insets) &&
    areStringArraysEqual(a.footerInlineActions, b.footerInlineActions) &&
    areStringArraysEqual(a.footerOverflowActions, b.footerOverflowActions)
  );
}

function areCenterChromeEqual(a: CenterChromeGeometry, b: CenterChromeGeometry): boolean {
  return (
    a.width === b.width &&
    a.headerVariant === b.headerVariant &&
    a.headerHeight === b.headerHeight &&
    a.showsTabRail === b.showsTabRail &&
    a.tabRailWidth === b.tabRailWidth &&
    a.floatingHeader === b.floatingHeader &&
    a.actionsPlacement === b.actionsPlacement
  );
}

function areCenterRegionsEqual(a: CenterRegionGeometry, b: CenterRegionGeometry): boolean {
  return (
    a.placement === b.placement &&
    a.visible === b.visible &&
    a.interactive === b.interactive &&
    a.width === b.width &&
    a.height === b.height &&
    areInsetsEqual(a.insets, b.insets) &&
    areCenterChromeEqual(a.chrome, b.chrome)
  );
}

function areTrailingRegionsEqual(a: TrailingRegionGeometry, b: TrailingRegionGeometry): boolean {
  return (
    a.placement === b.placement &&
    a.visible === b.visible &&
    a.interactive === b.interactive &&
    a.width === b.width &&
    a.height === b.height &&
    a.resizable === b.resizable &&
    a.containerWidth === b.containerWidth &&
    a.tabRailWidth === b.tabRailWidth &&
    areInsetsEqual(a.insets, b.insets)
  );
}

function areChromeCornersEqual(a: ShellChromeCornersLayout, b: ShellChromeCornersLayout): boolean {
  return (
    a.leading === b.leading &&
    a.center === b.center &&
    a.trailing === b.trailing &&
    a.sidebarToggleOwner === b.sidebarToggleOwner
  );
}

function areDivisionsEqual(
  a: DesktopDivisionLayout | null,
  b: DesktopDivisionLayout | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.sidebarWidth === b.sidebarWidth && a.gap === b.gap && a.contentWidth === b.contentWidth;
}

function useStableValue<T>(next: T, isEqual: (a: T, b: T) => boolean): T {
  const ref = useRef<T>(next);
  if (!isEqual(ref.current, next)) {
    ref.current = next;
  }
  return ref.current;
}

export interface ShellLayoutProviderProps {
  intent: ShellIntent;
  children: ReactNode;
  /**
   * When true (default), reconciles stale leading/trailing overlay targets in `usePanelStore`
   * after a placement transition removes overlay eligibility (for example, leading docking
   * invalidating an in-flight opening swipe). Set false in isolated unit tests that do not own
   * the global panel store.
   */
  reconcileOverlayStore?: boolean;
}

/**
 * Computes `solveShellLayout(viewport, intent)` synchronously in a single render pass and
 * exposes focused region contexts so unrelated consumers avoid redundant rerenders.
 */
export function ShellLayoutProvider({
  intent,
  children,
  reconcileOverlayStore = true,
}: ShellLayoutProviderProps) {
  const viewport = useViewportSnapshot();
  const solved = useMemo(() => solveShellLayout(viewport, intent), [viewport, intent]);

  const leading = useStableValue(solved.leading, areLeadingRegionsEqual);
  const leadingPresentation: LeftSidebarPresentation = leading.suspended
    ? "suspended"
    : leading.placement;
  const centerChrome = useStableValue(solved.center.chrome, areCenterChromeEqual);
  const center = useStableValue(
    useMemo(() => ({ ...solved.center, chrome: centerChrome }), [solved.center, centerChrome]),
    areCenterRegionsEqual,
  );
  const trailing = useStableValue(solved.trailing, areTrailingRegionsEqual);
  const chromeCorners = useStableValue(solved.chromeCorners, areChromeCornersEqual);
  const division = useStableValue(solved.division, areDivisionsEqual);

  const layout = useMemo<ShellLayout>(
    () => ({
      viewport: solved.viewport,
      canDockSidebars: solved.canDockSidebars,
      division,
      effectiveOverlay: solved.effectiveOverlay,
      leading,
      center,
      trailing,
      chromeCorners,
    }),
    [
      solved.viewport,
      solved.canDockSidebars,
      division,
      solved.effectiveOverlay,
      leading,
      center,
      trailing,
      chromeCorners,
    ],
  );

  // Reconcile transient overlay intent post-paint only when a region loses overlay eligibility
  // (never during render or layout-effect commit, preventing synchronous double renders).
  // A suspended compact sidebar behind Settings retains its `agent-list` target for Back return.
  const leadingRetainsOverlay = leading.placement === "overlay" || leading.suspended;
  const prevLeadingRetainedOverlayRef = useRef(leadingRetainsOverlay);
  useEffect(() => {
    if (!reconcileOverlayStore) return;
    const wasRetained = prevLeadingRetainedOverlayRef.current;
    prevLeadingRetainedOverlayRef.current = leadingRetainsOverlay;
    if (wasRetained && !leadingRetainsOverlay) {
      usePanelStore.getState().dropLeadingOverlay();
    } else if (
      !leadingRetainsOverlay &&
      usePanelStore.getState().mobilePanel.target === "agent-list"
    ) {
      usePanelStore.getState().dropLeadingOverlay();
    }
    if (layout.canDockSidebars && usePanelStore.getState().mobilePanel.target === "file-explorer") {
      usePanelStore.getState().dropCompactTrailingOverlay();
    }
  }, [leadingRetainsOverlay, layout.canDockSidebars, reconcileOverlayStore]);

  const leadingResizeStoreRef = useRef<LeadingResizeStore | null>(null);
  if (leadingResizeStoreRef.current === null) {
    leadingResizeStoreRef.current = createLeadingResizeStore();
  }

  return (
    <LeadingResizeStoreContext.Provider value={leadingResizeStoreRef.current}>
      <ShellLayoutContext.Provider value={layout}>
        <LeadingRegionContext.Provider value={leading}>
          <LeadingPresentationContext.Provider value={leadingPresentation}>
            <ShellCenterAndTrailingProviders
              center={center}
              centerChrome={centerChrome}
              trailing={trailing}
              chromeCorners={chromeCorners}
            >
              {children}
            </ShellCenterAndTrailingProviders>
          </LeadingPresentationContext.Provider>
        </LeadingRegionContext.Provider>
      </ShellLayoutContext.Provider>
    </LeadingResizeStoreContext.Provider>
  );
}

function ShellCenterAndTrailingProviders({
  center,
  centerChrome,
  trailing,
  chromeCorners,
  children,
}: {
  center: CenterRegionGeometry;
  centerChrome: CenterChromeGeometry;
  trailing: TrailingRegionGeometry;
  chromeCorners: ShellChromeCornersLayout;
  children: ReactNode;
}) {
  return (
    <CenterRegionContext.Provider value={center}>
      <CenterChromeContext.Provider value={centerChrome}>
        <TrailingRegionContext.Provider value={trailing}>
          <ShellChromeCornersContext.Provider value={chromeCorners}>
            {children}
          </ShellChromeCornersContext.Provider>
        </TrailingRegionContext.Provider>
      </CenterChromeContext.Provider>
    </CenterRegionContext.Provider>
  );
}

let cachedFallbackViewport: ViewportSnapshot | null = null;
let cachedFallbackShellLayout: ShellLayout | null = null;

function readFallbackShellLayout(): ShellLayout {
  const viewport = readFallbackViewportSnapshot();
  if (cachedFallbackViewport === viewport && cachedFallbackShellLayout !== null) {
    return cachedFallbackShellLayout;
  }
  cachedFallbackViewport = viewport;
  cachedFallbackShellLayout = solveShellLayout(viewport, DEFAULT_FALLBACK_INTENT);
  return cachedFallbackShellLayout;
}

function noopSubscribe(): () => void {
  return () => {};
}

function readFallbackLeadingPresentation(): LeftSidebarPresentation {
  const leading = readFallbackShellLayout().leading;
  return leading.suspended ? "suspended" : leading.placement;
}

/** Reads the full synchronous `ShellLayout`, falling back cleanly outside `ShellLayoutProvider`. */
export function useShellLayout(): ShellLayout {
  const layout = useContext(ShellLayoutContext);
  return useSyncExternalStore(
    layout !== null ? noopSubscribe : subscribeFallbackViewport,
    layout !== null ? () => layout : readFallbackShellLayout,
    layout !== null ? () => layout : readFallbackShellLayout,
  );
}

/**
 * Subscribes strictly to the leading sidebar's primitive presentation mode
 * (`"dock" | "overlay" | "hidden" | "suspended"`), so workspace rows never rerender on
 * unrelated window size or panel width changes.
 */
export function useLeadingPresentation(): LeftSidebarPresentation {
  const presentation = useContext(LeadingPresentationContext);
  return useSyncExternalStore(
    presentation !== null ? noopSubscribe : subscribeFallbackViewport,
    presentation !== null ? () => presentation : readFallbackLeadingPresentation,
    presentation !== null ? () => presentation : readFallbackLeadingPresentation,
  );
}

/** Subscribes strictly to leading region geometry (width, placement, insets, footer actions). */
export function useLeadingRegionLayout(): LeadingRegionGeometry {
  const leading = useContext(LeadingRegionContext);
  return useSyncExternalStore(
    leading !== null ? noopSubscribe : subscribeFallbackViewport,
    leading !== null ? () => leading : () => readFallbackShellLayout().leading,
    leading !== null ? () => leading : () => readFallbackShellLayout().leading,
  );
}

/** Subscribes strictly to center region geometry (width, height, insets, chrome). */
export function useCenterRegionLayout(): CenterRegionGeometry {
  const center = useContext(CenterRegionContext);
  return useSyncExternalStore(
    center !== null ? noopSubscribe : subscribeFallbackViewport,
    center !== null ? () => center : () => readFallbackShellLayout().center,
    center !== null ? () => center : () => readFallbackShellLayout().center,
  );
}

/** Subscribes strictly to center chrome geometry (headerVariant, headerHeight, tabRailWidth). */
export function useCenterChromeLayout(): CenterChromeGeometry {
  const chrome = useContext(CenterChromeContext);
  return useSyncExternalStore(
    chrome !== null ? noopSubscribe : subscribeFallbackViewport,
    chrome !== null ? () => chrome : () => readFallbackShellLayout().center.chrome,
    chrome !== null ? () => chrome : () => readFallbackShellLayout().center.chrome,
  );
}

/** Subscribes strictly to trailing region geometry (placement, width, containerWidth, tabRailWidth). */
export function useTrailingRegionLayout(): TrailingRegionGeometry {
  const trailing = useContext(TrailingRegionContext);
  return useSyncExternalStore(
    trailing !== null ? noopSubscribe : subscribeFallbackViewport,
    trailing !== null ? () => trailing : () => readFallbackShellLayout().trailing,
    trailing !== null ? () => trailing : () => readFallbackShellLayout().trailing,
  );
}

/** Subscribes strictly to chrome corner ownership and sidebar toggle ownership. */
export function useShellChromeCorners(): ShellChromeCornersLayout {
  const chromeCorners = useContext(ShellChromeCornersContext);
  return useSyncExternalStore(
    chromeCorners !== null ? noopSubscribe : subscribeFallbackViewport,
    chromeCorners !== null ? () => chromeCorners : () => readFallbackShellLayout().chromeCorners,
    chromeCorners !== null ? () => chromeCorners : () => readFallbackShellLayout().chromeCorners,
  );
}

/** True only while the user is actively dragging the leading sidebar's resize handle in this shell. */
export function useIsLeadingResizeActive(): boolean {
  const store = useContext(LeadingResizeStoreContext);
  return useSyncExternalStore(
    store !== null ? store.subscribe : noopSubscribe,
    store !== null ? store.getSnapshot : FALLBACK_LEADING_RESIZE_SNAPSHOT,
    store !== null ? store.getSnapshot : FALLBACK_LEADING_RESIZE_SNAPSHOT,
  );
}

/** Returns the setter that marks the enclosing shell's leading sidebar resize drag active/inactive. */
export function useSetLeadingResizeActive(): (input: { active: boolean }) => void {
  const store = useContext(LeadingResizeStoreContext);
  return store !== null ? store.setActive : NOOP_SET_LEADING_RESIZE_ACTIVE;
}
