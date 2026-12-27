import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  SafeAreaInsetsContext,
  useSafeAreaInsets,
  type EdgeInsets,
} from "react-native-safe-area-context";
import { isWeb } from "@/constants/platform";
import { useIsTouchPrimaryPointer } from "@/hooks/pointer-capabilities";
import {
  DEFAULT_SIDEBAR_WIDTH,
  usePanelStore,
  type LeftSidebarPresentation,
  type MobilePanelView,
} from "@/stores/panel-store";
import type { DesktopDivisionLayout } from "@/window-layout/model";
import { solveShellLayout } from "./solver";
import { resolveContentAreaPadding, type HorizontalPadding } from "./viewport-model";
import type {
  ActiveShellOverlay,
  CenterChromeGeometry,
  CenterRegionGeometry,
  ContentArea,
  LeadingRegionGeometry,
  ShellChromeCornersLayout,
  ShellIntent,
  ShellLayout,
  ShellStructuralLayout,
  TrailingRegionGeometry,
  ViewportSnapshot,
} from "./types";
import {
  FreezeBoundaryActiveContext,
  FrozenCompactViewportContext,
  FrozenViewportContext,
  readFallbackViewportSnapshot,
  subscribeFallbackViewport,
  useIsCompactViewport,
  useViewportSnapshot,
} from "./viewport-context";

const ShellLayoutContext = createContext<ShellStructuralLayout | null>(null);
const ContentAreaContext = createContext<ContentArea | null>(null);
const LeadingRegionContext = createContext<LeadingRegionGeometry | null>(null);
const LeadingPresentationContext = createContext<LeftSidebarPresentation | null>(null);
const LeadingDockedContext = createContext<boolean | null>(null);
const LeadingPresentationGetterContext = createContext<(() => LeftSidebarPresentation) | null>(
  null,
);
const EffectiveOverlayContext = createContext<ActiveShellOverlay | null>(null);
const CenterRegionContext = createContext<CenterRegionGeometry | null>(null);
const CenterChromeContext = createContext<CenterChromeGeometry | null>(null);
const TrailingRegionContext = createContext<TrailingRegionGeometry | null>(null);
const ShellChromeCornersContext = createContext<ShellChromeCornersLayout | null>(null);

// Distinct frozen context lane for `ShellLayoutFreezeBoundary` so React 19 lazy context
// propagation from outer live providers never wakes retained offscreen workspaces.
const FrozenShellLayoutContext = createContext<ShellStructuralLayout | null>(null);
const FrozenContentAreaContext = createContext<ContentArea | null>(null);
const FrozenLeadingRegionContext = createContext<LeadingRegionGeometry | null>(null);
const FrozenLeadingPresentationContext = createContext<LeftSidebarPresentation | null>(null);
const FrozenLeadingDockedContext = createContext<boolean | null>(null);
const FrozenLeadingPresentationGetterContext = createContext<
  (() => LeftSidebarPresentation) | null
>(null);
const FrozenEffectiveOverlayContext = createContext<ActiveShellOverlay | null>(null);
const FrozenCenterRegionContext = createContext<CenterRegionGeometry | null>(null);
const FrozenCenterChromeContext = createContext<CenterChromeGeometry | null>(null);
const FrozenTrailingRegionContext = createContext<TrailingRegionGeometry | null>(null);
const FrozenShellChromeCornersContext = createContext<ShellChromeCornersLayout | null>(null);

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

export function shellOverlayToMobilePanelTarget(overlay: ActiveShellOverlay): MobilePanelView {
  if (overlay === "leading") return "agent-list";
  if (overlay === "trailing") return "file-explorer";
  return "agent";
}

/**
 * Single write site that reconciles stale transient overlay intent in `usePanelStore` against
 * the solved `ShellLayout` placements.
 */
export function reconcileOverlayIntent(input: {
  layout: Pick<ShellLayout, "leading" | "trailing">;
  leadingPreviouslyRetainedOverlay: boolean;
}): void {
  const allowLeading = input.layout.leading.placement === "overlay";
  const allowTrailing = input.layout.trailing.placement === "overlay";
  usePanelStore.getState().reconcileOverlayTarget({
    allowLeading,
    allowTrailing,
    invalidateLeadingGesture: input.leadingPreviouslyRetainedOverlay && !allowLeading,
  });
}

function useMemoizedContentArea(solved: ContentArea): ContentArea {
  const { x, width } = solved;
  return useMemo<ContentArea>(() => ({ x, width }), [x, width]);
}

function useMemoizedInsets(insets: Readonly<EdgeInsets>): Readonly<EdgeInsets> {
  const { top, right, bottom, left } = insets;
  return useMemo(() => ({ top, right, bottom, left }), [top, right, bottom, left]);
}

function useMemoizedLeadingRegion(solved: LeadingRegionGeometry): LeadingRegionGeometry {
  const insets = useMemoizedInsets(solved.insets);
  const {
    placement,
    visible,
    interactive,
    width,
    height,
    resizable,
    toggleAsOverlay,
    widthLimit,
    footerRowWidth,
    footerSizing,
  } = solved;
  return useMemo<LeadingRegionGeometry>(
    () => ({
      placement,
      visible,
      interactive,
      width,
      height,
      insets,
      resizable,
      toggleAsOverlay,
      widthLimit,
      footerRowWidth,
      footerSizing,
    }),
    [
      placement,
      visible,
      interactive,
      width,
      height,
      insets,
      resizable,
      toggleAsOverlay,
      widthLimit,
      footerRowWidth,
      footerSizing,
    ],
  );
}

function useMemoizedCenterChrome(solved: CenterChromeGeometry): CenterChromeGeometry {
  const { width, headerVariant, headerHeight, showsTabRail, tabRailWidth, floatingHeader } = solved;
  return useMemo<CenterChromeGeometry>(
    () => ({
      width,
      headerVariant,
      headerHeight,
      showsTabRail,
      tabRailWidth,
      floatingHeader,
    }),
    [width, headerVariant, headerHeight, showsTabRail, tabRailWidth, floatingHeader],
  );
}

function useMemoizedCenterRegion(
  solved: CenterRegionGeometry,
  chrome: CenterChromeGeometry,
): CenterRegionGeometry {
  const insets = useMemoizedInsets(solved.insets);
  const { placement, visible, interactive, width, height } = solved;
  return useMemo<CenterRegionGeometry>(
    () => ({ placement, visible, interactive, width, height, insets, chrome }),
    [placement, visible, interactive, width, height, insets, chrome],
  );
}

function useMemoizedTrailingRegion(solved: TrailingRegionGeometry): TrailingRegionGeometry {
  const insets = useMemoizedInsets(solved.insets);
  const {
    placement,
    visible,
    interactive,
    width,
    height,
    resizable,
    minWidth,
    containerWidth,
    tabRailWidth,
    touchesVerticalBar,
  } = solved;
  return useMemo<TrailingRegionGeometry>(
    () => ({
      placement,
      visible,
      interactive,
      width,
      height,
      insets,
      resizable,
      minWidth,
      containerWidth,
      tabRailWidth,
      touchesVerticalBar,
    }),
    [
      placement,
      visible,
      interactive,
      width,
      height,
      insets,
      resizable,
      minWidth,
      containerWidth,
      tabRailWidth,
      touchesVerticalBar,
    ],
  );
}

function useMemoizedChromeCorners(solved: ShellChromeCornersLayout): ShellChromeCornersLayout {
  const { leading, center, trailing, sidebarToggleOwner } = solved;
  return useMemo<ShellChromeCornersLayout>(
    () => ({ leading, center, trailing, sidebarToggleOwner }),
    [leading, center, trailing, sidebarToggleOwner],
  );
}

function useMemoizedDivision(solved: DesktopDivisionLayout | null): DesktopDivisionLayout | null {
  const hasDivision = solved !== null;
  const sidebarWidth = solved?.sidebarWidth ?? 0;
  const gap = solved?.gap ?? 0;
  const contentWidth = solved?.contentWidth ?? 0;
  return useMemo<DesktopDivisionLayout | null>(
    () => (hasDivision ? { sidebarWidth, gap, contentWidth } : null),
    [hasDivision, sidebarWidth, gap, contentWidth],
  );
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
  const touchPrimaryPointer = useIsTouchPrimaryPointer();
  const resolvedIntent = useMemo(
    () => (intent.touchPrimaryPointer !== undefined ? intent : { ...intent, touchPrimaryPointer }),
    [intent, touchPrimaryPointer],
  );
  const solved = useMemo(
    () => solveShellLayout(viewport, resolvedIntent),
    [viewport, resolvedIntent],
  );

  const contentArea = useMemoizedContentArea(solved.contentArea);
  const leading = useMemoizedLeadingRegion(solved.leading);
  const leadingPresentation: LeftSidebarPresentation = leading.placement;
  const isLeadingDocked = leadingPresentation === "dock";
  const leadingPresentationRef = useRef<LeftSidebarPresentation>(leadingPresentation);
  useLayoutEffect(() => {
    leadingPresentationRef.current = leadingPresentation;
  }, [leadingPresentation]);
  const getLeadingPresentation = useCallback(() => leadingPresentationRef.current, []);
  const centerChrome = useMemoizedCenterChrome(solved.center.chrome);
  const center = useMemoizedCenterRegion(solved.center, centerChrome);
  const trailing = useMemoizedTrailingRegion(solved.trailing);
  const chromeCorners = useMemoizedChromeCorners(solved.chromeCorners);
  const division = useMemoizedDivision(solved.division);
  const effectiveOverlay = solved.effectiveOverlay;

  const layout = useMemo<ShellStructuralLayout>(
    () => ({
      viewport: solved.viewport,
      contentArea,
      canDockSidebars: solved.canDockSidebars,
      division,
      leading,
      center,
      trailing,
      chromeCorners,
    }),
    [
      solved.viewport,
      contentArea,
      solved.canDockSidebars,
      division,
      leading,
      center,
      trailing,
      chromeCorners,
    ],
  );

  // Reconcile transient overlay intent post-paint only when a region loses overlay eligibility
  // (never during render or layout-effect commit, preventing synchronous double renders).
  const leadingRetainsOverlay = leading.placement === "overlay";
  const prevLeadingRetainedOverlayRef = useRef(leadingRetainsOverlay);
  useEffect(() => {
    const leadingPreviouslyRetainedOverlay = prevLeadingRetainedOverlayRef.current;
    prevLeadingRetainedOverlayRef.current = leadingRetainsOverlay;
    if (!reconcileOverlayStore) return;
    reconcileOverlayIntent({
      layout: { leading, trailing },
      leadingPreviouslyRetainedOverlay,
    });
  }, [leading, leadingRetainsOverlay, reconcileOverlayStore, trailing]);

  const [leadingResizeStore] = useState(createLeadingResizeStore);

  return (
    <LeadingResizeStoreContext.Provider value={leadingResizeStore}>
      <ShellLayoutContext.Provider value={layout}>
        <ContentAreaContext.Provider value={contentArea}>
          <ShellLeadingProviders
            leading={leading}
            leadingPresentation={leadingPresentation}
            isLeadingDocked={isLeadingDocked}
            getLeadingPresentation={getLeadingPresentation}
            effectiveOverlay={effectiveOverlay}
          >
            <ShellCenterAndTrailingProviders
              center={center}
              centerChrome={centerChrome}
              trailing={trailing}
              chromeCorners={chromeCorners}
            >
              {children}
            </ShellCenterAndTrailingProviders>
          </ShellLeadingProviders>
        </ContentAreaContext.Provider>
      </ShellLayoutContext.Provider>
    </LeadingResizeStoreContext.Provider>
  );
}

function ShellLeadingProviders({
  leading,
  leadingPresentation,
  isLeadingDocked,
  getLeadingPresentation,
  effectiveOverlay,
  children,
}: {
  leading: LeadingRegionGeometry;
  leadingPresentation: LeftSidebarPresentation;
  isLeadingDocked: boolean;
  getLeadingPresentation: () => LeftSidebarPresentation;
  effectiveOverlay: ActiveShellOverlay;
  children: ReactNode;
}) {
  return (
    <LeadingRegionContext.Provider value={leading}>
      <LeadingPresentationContext.Provider value={leadingPresentation}>
        <LeadingDockedContext.Provider value={isLeadingDocked}>
          <LeadingPresentationGetterContext.Provider value={getLeadingPresentation}>
            <EffectiveOverlayContext.Provider value={effectiveOverlay}>
              {children}
            </EffectiveOverlayContext.Provider>
          </LeadingPresentationGetterContext.Provider>
        </LeadingDockedContext.Provider>
      </LeadingPresentationContext.Provider>
    </LeadingRegionContext.Provider>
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

interface FrozenShellSnapshot {
  viewport: ViewportSnapshot;
  isCompact: boolean;
  safeArea: EdgeInsets;
  layout: ShellStructuralLayout;
  contentArea: ContentArea;
  leading: LeadingRegionGeometry;
  leadingPresentation: LeftSidebarPresentation;
  effectiveOverlay: ActiveShellOverlay;
  center: CenterRegionGeometry;
  centerChrome: CenterChromeGeometry;
  trailing: TrailingRegionGeometry;
  chromeCorners: ShellChromeCornersLayout;
}

/**
 * Latches every viewport, safe-area, and shell-layout context value while `frozen` is true so
 * retained offscreen screens (such as background workspaces in the workspace deck) skip all
 * shell-resize rerenders while staying mounted, then receive the live settled geometry on Frame 1
 * when refocused. Pass a memoized `children` element so React bails out of the frozen subtree.
 */
export function ShellLayoutFreezeBoundary({
  frozen,
  children,
}: {
  frozen: boolean;
  children: ReactNode;
}) {
  const viewport = useViewportSnapshot();
  const isCompact = useIsCompactViewport();
  const safeArea = useSafeAreaInsets();
  const layout = useShellLayout();
  const contentArea = useContentArea();
  const leading = useLeadingRegionLayout();
  const leadingPresentation = useLeadingPresentation();
  const effectiveOverlay = useEffectiveOverlay();
  const center = useCenterRegionLayout();
  const centerChrome = useCenterChromeLayout();
  const trailing = useTrailingRegionLayout();
  const chromeCorners = useShellChromeCorners();

  const [frozenSnapshot, setFrozenSnapshot] = useState<FrozenShellSnapshot | null>(() =>
    frozen
      ? {
          viewport,
          isCompact,
          safeArea,
          layout,
          contentArea,
          leading,
          leadingPresentation,
          effectiveOverlay,
          center,
          centerChrome,
          trailing,
          chromeCorners,
        }
      : null,
  );

  if (frozen && frozenSnapshot === null) {
    setFrozenSnapshot({
      viewport,
      isCompact,
      safeArea,
      layout,
      contentArea,
      leading,
      leadingPresentation,
      effectiveOverlay,
      center,
      centerChrome,
      trailing,
      chromeCorners,
    });
  } else if (!frozen && frozenSnapshot !== null) {
    setFrozenSnapshot(null);
  }

  const active = frozen && frozenSnapshot !== null ? frozenSnapshot : null;
  const effectiveLeadingPresentation = active ? active.leadingPresentation : leadingPresentation;
  const effectiveLeadingDocked = effectiveLeadingPresentation === "dock";
  const frozenLeadingPresentationRef = useRef<LeftSidebarPresentation>(
    effectiveLeadingPresentation,
  );
  useLayoutEffect(() => {
    frozenLeadingPresentationRef.current = effectiveLeadingPresentation;
  }, [effectiveLeadingPresentation]);
  const getFrozenLeadingPresentation = useCallback(() => frozenLeadingPresentationRef.current, []);

  return (
    <FreezeBoundaryActiveContext.Provider value={true}>
      <FrozenViewportContext.Provider value={active ? active.viewport : viewport}>
        <FrozenCompactViewportContext.Provider value={active ? active.isCompact : isCompact}>
          <SafeAreaInsetsContext.Provider value={active ? active.safeArea : safeArea}>
            <FrozenShellLeadingProviders
              layout={active ? active.layout : layout}
              contentArea={active ? active.contentArea : contentArea}
              leading={active ? active.leading : leading}
              leadingPresentation={effectiveLeadingPresentation}
              leadingDocked={effectiveLeadingDocked}
              getLeadingPresentation={getFrozenLeadingPresentation}
              effectiveOverlay={active ? active.effectiveOverlay : effectiveOverlay}
              center={active ? active.center : center}
              centerChrome={active ? active.centerChrome : centerChrome}
              trailing={active ? active.trailing : trailing}
              chromeCorners={active ? active.chromeCorners : chromeCorners}
            >
              {children}
            </FrozenShellLeadingProviders>
          </SafeAreaInsetsContext.Provider>
        </FrozenCompactViewportContext.Provider>
      </FrozenViewportContext.Provider>
    </FreezeBoundaryActiveContext.Provider>
  );
}

function FrozenShellLeadingProviders({
  layout,
  contentArea,
  leading,
  leadingPresentation,
  leadingDocked,
  getLeadingPresentation,
  effectiveOverlay,
  center,
  centerChrome,
  trailing,
  chromeCorners,
  children,
}: {
  layout: ShellStructuralLayout;
  contentArea: ContentArea;
  leading: LeadingRegionGeometry;
  leadingPresentation: LeftSidebarPresentation;
  leadingDocked: boolean;
  getLeadingPresentation: () => LeftSidebarPresentation;
  effectiveOverlay: ActiveShellOverlay;
  center: CenterRegionGeometry;
  centerChrome: CenterChromeGeometry;
  trailing: TrailingRegionGeometry;
  chromeCorners: ShellChromeCornersLayout;
  children: ReactNode;
}) {
  return (
    <FrozenShellLayoutContext.Provider value={layout}>
      <FrozenLeadingRegionContext.Provider value={leading}>
        <FrozenLeadingPresentationContext.Provider value={leadingPresentation}>
          <FrozenLeadingDockedContext.Provider value={leadingDocked}>
            <FrozenLeadingPresentationGetterContext.Provider value={getLeadingPresentation}>
              <FrozenEffectiveOverlayContext.Provider value={effectiveOverlay}>
                <FrozenShellCenterAndTrailingProviders
                  contentArea={contentArea}
                  center={center}
                  centerChrome={centerChrome}
                  trailing={trailing}
                  chromeCorners={chromeCorners}
                >
                  {children}
                </FrozenShellCenterAndTrailingProviders>
              </FrozenEffectiveOverlayContext.Provider>
            </FrozenLeadingPresentationGetterContext.Provider>
          </FrozenLeadingDockedContext.Provider>
        </FrozenLeadingPresentationContext.Provider>
      </FrozenLeadingRegionContext.Provider>
    </FrozenShellLayoutContext.Provider>
  );
}

function FrozenShellCenterAndTrailingProviders({
  contentArea,
  center,
  centerChrome,
  trailing,
  chromeCorners,
  children,
}: {
  contentArea: ContentArea;
  center: CenterRegionGeometry;
  centerChrome: CenterChromeGeometry;
  trailing: TrailingRegionGeometry;
  chromeCorners: ShellChromeCornersLayout;
  children: ReactNode;
}) {
  return (
    <FrozenContentAreaContext.Provider value={contentArea}>
      <FrozenCenterRegionContext.Provider value={center}>
        <FrozenCenterChromeContext.Provider value={centerChrome}>
          <FrozenTrailingRegionContext.Provider value={trailing}>
            <FrozenShellChromeCornersContext.Provider value={chromeCorners}>
              {children}
            </FrozenShellChromeCornersContext.Provider>
          </FrozenTrailingRegionContext.Provider>
        </FrozenCenterChromeContext.Provider>
      </FrozenCenterRegionContext.Provider>
    </FrozenContentAreaContext.Provider>
  );
}

let cachedFallbackViewport: ViewportSnapshot | null = null;
let cachedFallbackShellLayout: ShellLayout | null = null;
let cachedFallbackStructuralShellLayout: ShellStructuralLayout | null = null;

function readFallbackShellLayout(): ShellLayout {
  const viewport = readFallbackViewportSnapshot();
  if (cachedFallbackViewport === viewport && cachedFallbackShellLayout !== null) {
    return cachedFallbackShellLayout;
  }
  const solved = solveShellLayout(viewport, DEFAULT_FALLBACK_INTENT);
  const { effectiveOverlay: _effectiveOverlay, ...structural } = solved;
  cachedFallbackViewport = viewport;
  cachedFallbackShellLayout = solved;
  cachedFallbackStructuralShellLayout = structural;
  return cachedFallbackShellLayout;
}

function readFallbackStructuralShellLayout(): ShellStructuralLayout {
  readFallbackShellLayout();
  return cachedFallbackStructuralShellLayout!;
}

function noopSubscribe(): () => void {
  return () => {};
}

function readFallbackLeadingPresentation(): LeftSidebarPresentation {
  return readFallbackShellLayout().leading.placement;
}

function readFallbackIsLeadingDocked(): boolean {
  return readFallbackLeadingPresentation() === "dock";
}

function readFallbackEffectiveOverlay(): ActiveShellOverlay {
  return readFallbackShellLayout().effectiveOverlay;
}

/**
 * Reads structural `ShellLayout` without subscribing to `effectiveOverlay` (`useEffectiveOverlay()`),
 * falling back cleanly outside `ShellLayoutProvider`.
 */
export function useShellLayout(): ShellStructuralLayout {
  const insideFreezeBoundary = useContext(FreezeBoundaryActiveContext);
  const layout = useContext(insideFreezeBoundary ? FrozenShellLayoutContext : ShellLayoutContext);
  return useSyncExternalStore(
    layout !== null ? noopSubscribe : subscribeFallbackViewport,
    layout !== null ? () => layout : readFallbackStructuralShellLayout,
    layout !== null ? () => layout : readFallbackStructuralShellLayout,
  );
}

/**
 * Subscribes strictly to the leading sidebar's primitive presentation mode
 * (`"dock" | "overlay" | "hidden"`), so workspace rows never rerender on
 * unrelated window size or panel width changes.
 */
export function useLeadingPresentation(): LeftSidebarPresentation {
  const insideFreezeBoundary = useContext(FreezeBoundaryActiveContext);
  const presentation = useContext(
    insideFreezeBoundary ? FrozenLeadingPresentationContext : LeadingPresentationContext,
  );
  return useSyncExternalStore(
    presentation !== null ? noopSubscribe : subscribeFallbackViewport,
    presentation !== null ? () => presentation : readFallbackLeadingPresentation,
    presentation !== null ? () => presentation : readFallbackLeadingPresentation,
  );
}

/**
 * Subscribes strictly to whether the leading sidebar is docked (`true` only for `"dock"`),
 * ignoring transitions between non-docked states (`"overlay" <-> "hidden"`).
 */
export function useIsLeadingDocked(): boolean {
  const insideFreezeBoundary = useContext(FreezeBoundaryActiveContext);
  const isDocked = useContext(
    insideFreezeBoundary ? FrozenLeadingDockedContext : LeadingDockedContext,
  );
  return useSyncExternalStore(
    isDocked !== null ? noopSubscribe : subscribeFallbackViewport,
    isDocked !== null ? () => isDocked : readFallbackIsLeadingDocked,
    isDocked !== null ? () => isDocked : readFallbackIsLeadingDocked,
  );
}

/**
 * Returns a stable imperative getter for the current `LeftSidebarPresentation` so event
 * callbacks can read the exact presentation without subscribing the caller to non-docked changes.
 */
export function useGetLeadingPresentation(): () => LeftSidebarPresentation {
  const insideFreezeBoundary = useContext(FreezeBoundaryActiveContext);
  const getter = useContext(
    insideFreezeBoundary
      ? FrozenLeadingPresentationGetterContext
      : LeadingPresentationGetterContext,
  );
  return getter ?? readFallbackLeadingPresentation;
}

/** Subscribes strictly to the solved effective overlay target (`"none" | "leading" | "trailing"`). */
export function useEffectiveOverlay(): ActiveShellOverlay {
  const insideFreezeBoundary = useContext(FreezeBoundaryActiveContext);
  const overlay = useContext(
    insideFreezeBoundary ? FrozenEffectiveOverlayContext : EffectiveOverlayContext,
  );
  return useSyncExternalStore(
    overlay !== null ? noopSubscribe : subscribeFallbackViewport,
    overlay !== null ? () => overlay : readFallbackEffectiveOverlay,
    overlay !== null ? () => overlay : readFallbackEffectiveOverlay,
  );
}

/** Subscribes strictly to the horizontal content area (`{ x, width }`) between system columns. */
export function useContentArea(): ContentArea {
  const insideFreezeBoundary = useContext(FreezeBoundaryActiveContext);
  const contentArea = useContext(
    insideFreezeBoundary ? FrozenContentAreaContext : ContentAreaContext,
  );
  return useSyncExternalStore(
    contentArea !== null ? noopSubscribe : subscribeFallbackViewport,
    contentArea !== null ? () => contentArea : () => readFallbackShellLayout().contentArea,
    contentArea !== null ? () => contentArea : () => readFallbackShellLayout().contentArea,
  );
}

export interface ContentAreaFrameInsets {
  readonly padding: HorizontalPadding;
  readonly paddingStyle: { readonly paddingLeft: number; readonly paddingRight: number };
  readonly contentInsets: EdgeInsets;
}

/**
 * Horizontal padding derived from `ViewportContext` so full-width overlays — including root
 * bottom-sheet portals mounted outside `ShellLayoutProvider` — stay clear of system columns.
 */
export function useContentAreaPadding(): HorizontalPadding {
  const viewport = useViewportSnapshot();
  const { left, right } = resolveContentAreaPadding(viewport);
  return useMemo(() => ({ left, right }), [left, right]);
}

/**
 * Pairs horizontal `contentArea` padding with descendant `SafeAreaInsetsContext` values whose
 * `left` and `right` are zeroed so full-width overlays never double-pad nested controls.
 */
export function useContentAreaFrameInsets(): ContentAreaFrameInsets {
  const insets = useSafeAreaInsets();
  const padding = useContentAreaPadding();
  const paddingStyle = useMemo(
    () => ({ paddingLeft: padding.left, paddingRight: padding.right }),
    [padding.left, padding.right],
  );
  const contentInsets = useMemo(
    () => ({ top: insets.top, bottom: insets.bottom, left: 0, right: 0 }),
    [insets.top, insets.bottom],
  );
  return useMemo(
    () => ({ padding, paddingStyle, contentInsets }),
    [padding, paddingStyle, contentInsets],
  );
}

/** Subscribes strictly to leading region geometry (width, placement, insets, footer actions). */
export function useLeadingRegionLayout(): LeadingRegionGeometry {
  const insideFreezeBoundary = useContext(FreezeBoundaryActiveContext);
  const leading = useContext(
    insideFreezeBoundary ? FrozenLeadingRegionContext : LeadingRegionContext,
  );
  return useSyncExternalStore(
    leading !== null ? noopSubscribe : subscribeFallbackViewport,
    leading !== null ? () => leading : () => readFallbackShellLayout().leading,
    leading !== null ? () => leading : () => readFallbackShellLayout().leading,
  );
}

/** Subscribes strictly to center region geometry (width, height, insets, chrome). */
export function useCenterRegionLayout(): CenterRegionGeometry {
  const insideFreezeBoundary = useContext(FreezeBoundaryActiveContext);
  const center = useContext(insideFreezeBoundary ? FrozenCenterRegionContext : CenterRegionContext);
  return useSyncExternalStore(
    center !== null ? noopSubscribe : subscribeFallbackViewport,
    center !== null ? () => center : () => readFallbackShellLayout().center,
    center !== null ? () => center : () => readFallbackShellLayout().center,
  );
}

/** Subscribes strictly to center chrome geometry (headerVariant, headerHeight, tabRailWidth). */
export function useCenterChromeLayout(): CenterChromeGeometry {
  const insideFreezeBoundary = useContext(FreezeBoundaryActiveContext);
  const chrome = useContext(insideFreezeBoundary ? FrozenCenterChromeContext : CenterChromeContext);
  return useSyncExternalStore(
    chrome !== null ? noopSubscribe : subscribeFallbackViewport,
    chrome !== null ? () => chrome : () => readFallbackShellLayout().center.chrome,
    chrome !== null ? () => chrome : () => readFallbackShellLayout().center.chrome,
  );
}

/** Subscribes strictly to trailing region geometry (placement, width, containerWidth, tabRailWidth). */
export function useTrailingRegionLayout(): TrailingRegionGeometry {
  const insideFreezeBoundary = useContext(FreezeBoundaryActiveContext);
  const trailing = useContext(
    insideFreezeBoundary ? FrozenTrailingRegionContext : TrailingRegionContext,
  );
  return useSyncExternalStore(
    trailing !== null ? noopSubscribe : subscribeFallbackViewport,
    trailing !== null ? () => trailing : () => readFallbackShellLayout().trailing,
    trailing !== null ? () => trailing : () => readFallbackShellLayout().trailing,
  );
}

/** Subscribes strictly to chrome corner ownership and sidebar toggle ownership. */
export function useShellChromeCorners(): ShellChromeCornersLayout {
  const insideFreezeBoundary = useContext(FreezeBoundaryActiveContext);
  const chromeCorners = useContext(
    insideFreezeBoundary ? FrozenShellChromeCornersContext : ShellChromeCornersContext,
  );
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
