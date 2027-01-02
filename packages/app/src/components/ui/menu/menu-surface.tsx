import { ActionCover } from "@/actions";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import {
  Pressable,
  Text,
  View,
  useWindowDimensions,
  type LayoutChangeEvent,
  type PointerEvent,
  type ScrollView,
} from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  BottomSheetScrollView,
  KEYBOARD_STATUS,
  useBottomSheetInternal,
} from "@gorhom/bottom-sheet";
import Animated, {
  useAnimatedReaction,
  useAnimatedStyle,
  useSharedValue,
} from "react-native-reanimated";
import ChevronLeft from "lucide-react-native/icons/chevron-left";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { useContentAreaFrameInsets } from "@/shell-layout";
import { BottomSafeAreaInset } from "@/components/ui/bottom-safe-area-inset";
import {
  BottomSheetScope,
  useAttachSheetContentDrag,
  type SheetScrollMetricsReporter,
} from "@/components/ui/bottom-sheet-scope";
import {
  getBottomSheetVisibleContentHeight,
  IsolatedBottomSheetModal,
  useIsolatedBottomSheetVisibility,
  useOverlayDismissal,
  type ContextBridge,
} from "@/components/ui/isolated-bottom-sheet-modal";
import {
  FULL_SHEET_SNAP_POINTS,
  SheetBackground,
  SheetHandle,
} from "@/components/adaptive-modal-sheet";
import { SPACING, type Theme } from "@/styles/theme";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { scrollActiveOptionIntoView } from "@/components/ui/scroll-active-option";
import {
  hasFocusedTextInput,
  useHardwareKeyboardPresent,
  type KeyboardFocusScope,
} from "@/keyboard";
import { useMenuContext, MenuContextProvider } from "./menu-context";
import { MenuPage } from "./menu-item";
import {
  createMenuKeyboardController,
  MENU_OVERLAY_ITEM_KEYS,
  MENU_OVERLAY_NON_ITEM_KEYS,
  MenuKeyboardProvider,
  type MenuKeyboardController,
} from "./menu-keyboard";
import { currentPageId, isSubPageOpen } from "./menu-navigation";
import { AnchoredSurface, MenuOverlay } from "./menu-overlay";
import { isHoverPointer } from "./menu-pointer";
import {
  getMenuSheetBottomPadding,
  resolveSheetCanvasScrollContentHeight,
  resolveSheetCanvasStaticContentHeight,
} from "./menu-sheet-layout";
import type { Alignment, Placement } from "../anchor";

const ThemedChevronLeft = withUnistyles(ChevronLeft);
const mutedIconMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

/** How long the pointer must rest on a submenu row before its flyout opens. */
const HOVER_OPEN_DELAY_MS = 90;
/**
 * How long a flyout survives after the pointer leaves. The pointer still crosses sibling rows on
 * its way down into the flyout, so leaving the trigger cannot close it immediately.
 */
const HOVER_CLOSE_GRACE_MS = 260;
/**
 * How far the flyout sits *over* its parent surface rather than beside it. The overlap is what
 * makes the hand-off reliable: with a gap there is a strip of backdrop between the two where the
 * pointer belongs to neither, and every pixel of it is a chance to dismiss the thing you are
 * reaching for. Overlapping removes the strip instead of timing around it.
 */
const SUBMENU_OVERLAP = 5;

export interface MenuListPageDefinition {
  id: string;
  title: string;
  content: ReactNode;
  /**
   * Whether the pointer opens and closes this page on its own. Default true.
   *
   * A page that takes typed input sets this false: hover intent would open it on a pointer that
   * was only passing through, and then dismiss it — draft and all — the moment the hands moved
   * to the keyboard and the mouse drifted off the flyout. While such a page is open, the whole
   * surface stops closing on hover, since its parent leads back to the same dismissal.
   */
  hoverIntent?: boolean;
  /** Overrides the surface's `scrollable` mode for this page when provided. */
  scrollable?: boolean;
  fill?: false;
}

/**
 * A sheet page that takes the sheet's full height and draws everything itself, header included:
 * no back header, no scroller, no content panning. Only the sheet presentation opens one; a
 * popover never has a trigger for it.
 */
export interface MenuFillPageDefinition {
  id: string;
  fill: true;
  content: ReactNode;
}

export type MenuPageDefinition = MenuListPageDefinition | MenuFillPageDefinition;

function pageHoverIntent(page: MenuPageDefinition | undefined): boolean {
  return !page || page.fill === true || page.hoverIntent !== false;
}

interface MenuSurfaceContextValue {
  registerSubAnchor: (id: string, ref: React.RefObject<View | null>) => void;
  hoverOpen: (sub: { id: string; depth: number }) => void;
  hoverClose: (depth: number) => void;
  cancelHoverClose: () => void;
}

const MenuSurfaceContext = createContext<MenuSurfaceContextValue | null>(null);

export function useMenuSurface(componentName: string): MenuSurfaceContextValue {
  const ctx = useContext(MenuSurfaceContext);
  if (!ctx) {
    throw new Error(`${componentName} must be used within <MenuSurface />`);
  }
  return ctx;
}

export interface MenuSurfaceProps {
  /** Root page content. */
  children: ReactNode;
  /** Sub pages, reachable from a `MenuSubTrigger` on the root page. */
  pages?: readonly MenuPageDefinition[];
  /** Title shown on the sheet's root page. Sheets always have a header; popovers never do. */
  sheetTitle?: string;
  /** Controls on the right of the sheet's root title. */
  sheetTrailing?: ReactNode;
  side?: Placement;
  align?: Alignment;
  offset?: number;
  width?: number;
  minWidth?: number;
  maxWidth?: number;
  maxHeight?: number;
  fullWidth?: boolean;
  horizontalPadding?: number;
  scrollable?: boolean;
  testID?: string;
  /** Limits ordinary app shortcuts to the time this menu owns keyboard focus. */
  keyboardFocusScope?: KeyboardFocusScope;
  /** Runs after the surface finishes dismissing (sheet dismissal or popover close). */
  onDismissed?: () => void;
}

/**
 * The open menu. Reads its presentation from the menu root and renders either an anchored
 * popover (plus one flyout per open submenu) or a bottom sheet showing one page at a time.
 */
export function MenuSurface(props: MenuSurfaceProps): ReactElement | null {
  const { presentation, open, setOpen, path, prunePages } = useMenuContext("MenuSurface");
  // A closed menu has nothing to take down, so it doesn't follow its panel.
  const active = useRetainedPanelActive({ subscribe: open });
  const isSheet = presentation === "sheet";
  const { sheetMounted, handleSheetDismissed } = useOverlayDismissal({
    open,
    active,
    isSheet,
    onDismissed: props.onDismissed,
  });

  // An open page whose definition went away (its row was removed) falls back to its parent, so
  // neither a render nor a later Back walks a path to a page that no longer exists.
  const { pages } = props;
  useEffect(() => {
    if (path.length === 0) return;
    prunePages((id) => pages?.some((page) => page.id === id) ?? false);
  }, [pages, path, prunePages]);
  // A menu belongs to the panel that opened it. When that panel leaves the screen the menu closes
  // for good, rather than waiting hidden to reappear with the panel: a row that opened a sheet
  // and promoted it to a tab, say, would otherwise bring the list back on the next tab switch.
  useEffect(() => {
    if (!active && open) setOpen(false);
  }, [active, open, setOpen]);
  // A sheet outlives `open` until it has dismissed; a popover has nothing to finish.
  if (isSheet) {
    return sheetMounted ? <MenuSheetSurface {...props} onDismissed={handleSheetDismissed} /> : null;
  }
  // Portals escape the hidden panel. Remove the surface in its inactive commit,
  // before freezing can suspend an async menu action's closing update.
  return open && active ? <MenuPopoverSurface {...props} /> : null;
}

function useSubAnchors(): {
  value: MenuSurfaceContextValue;
  getAnchor: (id: string) => React.RefObject<View | null> | null;
  clearTimers: () => void;
} {
  const anchors = useRef(new Map<string, React.RefObject<View | null>>());
  const openTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { openSub, closeSub } = useMenuContext("MenuSurface");

  const clearTimers = useCallback(() => {
    if (openTimer.current) clearTimeout(openTimer.current);
    if (closeTimer.current) clearTimeout(closeTimer.current);
    openTimer.current = null;
    closeTimer.current = null;
  }, []);

  // A popover leaves the tree when its menu closes. A hover timer left pending would open its page
  // on the closed menu, and the next open would draw that flyout before its row exists to anchor it.
  useEffect(() => clearTimers, [clearTimers]);

  const registerSubAnchor = useCallback((id: string, ref: React.RefObject<View | null>) => {
    anchors.current.set(id, ref);
  }, []);

  const hoverOpen = useCallback(
    (sub: { id: string; depth: number }) => {
      clearTimers();
      openTimer.current = setTimeout(() => openSub(sub), HOVER_OPEN_DELAY_MS);
    },
    [clearTimers, openSub],
  );

  const hoverClose = useCallback(
    (depth: number) => {
      if (openTimer.current) clearTimeout(openTimer.current);
      openTimer.current = null;
      if (closeTimer.current) clearTimeout(closeTimer.current);
      closeTimer.current = setTimeout(() => closeSub(depth), HOVER_CLOSE_GRACE_MS);
    },
    [closeSub],
  );

  const cancelHoverClose = useCallback(() => {
    if (closeTimer.current) clearTimeout(closeTimer.current);
    closeTimer.current = null;
  }, []);

  const value = useMemo(
    () => ({ registerSubAnchor, hoverOpen, hoverClose, cancelHoverClose }),
    [registerSubAnchor, hoverOpen, hoverClose, cancelHoverClose],
  );

  const getAnchor = useCallback((id: string) => anchors.current.get(id) ?? null, []);

  return { value, getAnchor, clearTimers };
}

function MenuPopoverSurface({
  children,
  pages = [],
  side = "bottom",
  align = "start",
  offset = 4,
  width,
  minWidth = 180,
  maxWidth,
  maxHeight,
  fullWidth = false,
  horizontalPadding = 16,
  scrollable,
  testID,
  keyboardFocusScope,
}: MenuSurfaceProps): ReactElement | null {
  const menu = useMenuContext("MenuSurface");
  const hasHardwareKeyboard = useHardwareKeyboardPresent();
  const { value: surfaceValue, getAnchor, clearTimers } = useSubAnchors();
  const pathRef = useRef(menu.path);
  pathRef.current = menu.path;
  const closeSubRef = useRef(menu.closeSub);
  closeSubRef.current = menu.closeSub;
  const clearTimersRef = useRef(clearTimers);
  clearTimersRef.current = clearTimers;
  const scrollViewsByDepthRef = useRef(new Map<number, ScrollView | null>());

  const keyboardController = useMemo<MenuKeyboardController>(
    () =>
      createMenuKeyboardController({
        hasFocusedTextInput,
        getOpenPath: () => pathRef.current,
        closeSub: (depth) => closeSubRef.current(depth),
        cancelHoverTimers: () => clearTimersRef.current(),
        onActiveItemChanged: (depth, item) => {
          const scrollView = scrollViewsByDepthRef.current.get(depth);
          if (scrollView) {
            scrollActiveOptionIntoView({ current: scrollView }, item.optionId);
          }
        },
      }),
    [],
  );

  const keyboardSnapshot = useSyncExternalStore(
    keyboardController.subscribe,
    keyboardController.getSnapshot,
    keyboardController.getSnapshot,
  );
  const overlayKeys = keyboardSnapshot.itemFocusOwned
    ? MENU_OVERLAY_ITEM_KEYS
    : MENU_OVERLAY_NON_ITEM_KEYS;

  const registerScrollView = useCallback((depth: number, node: ScrollView | null) => {
    if (node) {
      scrollViewsByDepthRef.current.set(depth, node);
    } else {
      scrollViewsByDepthRef.current.delete(depth);
    }
  }, []);

  const setRootScrollViewRef = useCallback(
    (node: ScrollView | null) => registerScrollView(0, node),
    [registerScrollView],
  );

  const handleRootPlaced = useCallback(() => {
    keyboardController.onPagePlaced(0, hasHardwareKeyboard);
  }, [hasHardwareKeyboard, keyboardController]);

  const handleClose = useCallback(() => menu.setOpen(false), [menu]);

  // Every open page in the path gets its own flyout, so a submenu of a submenu simply stacks.
  const openPages = useMemo(
    () =>
      menu.path
        .map((id, depth) => {
          const page = pages.find((candidate) => candidate.id === id);
          return page ? { page, depth } : null;
        })
        .filter((entry): entry is { page: MenuPageDefinition; depth: number } => entry !== null),
    [menu.path, pages],
  );

  // `hoverIntent: false` takes a page off the pointer entirely — it is not opened by resting on
  // its trigger, and while it is open nothing on this surface closes on a pointer leaving it.
  const hoverValue = useMemo<MenuSurfaceContextValue>(() => {
    const locked = openPages.some(({ page }) => !pageHoverIntent(page));
    return {
      ...surfaceValue,
      hoverOpen: (sub) => {
        if (!pageHoverIntent(pages.find((page) => page.id === sub.id))) return;
        surfaceValue.hoverOpen(sub);
      },
      hoverClose: (depth) => {
        if (locked) return;
        surfaceValue.hoverClose(depth);
      },
    };
  }, [openPages, pages, surfaceValue]);

  return (
    <MenuSurfaceContext.Provider value={hoverValue}>
      <MenuKeyboardProvider value={keyboardController}>
        <MenuOverlay
          visible={menu.open}
          onClose={handleClose}
          keys={overlayKeys}
          onKeyDown={keyboardController.handleKeyDown}
          restoreFocusRef={menu.triggerRef}
        >
          <>
            <AnchoredSurface
              open={menu.open}
              onClose={handleClose}
              anchorRect={menu.anchorRect}
              anchorRef={menu.triggerRef}
              side={side}
              align={align}
              offset={offset}
              width={width}
              minWidth={minWidth}
              maxWidth={maxWidth}
              maxHeight={maxHeight}
              fullWidth={fullWidth}
              horizontalPadding={horizontalPadding}
              scrollable={Boolean(scrollable)}
              onPlaced={handleRootPlaced}
              scrollViewRef={setRootScrollViewRef}
              testID={testID}
              keyboardFocusScope={keyboardFocusScope}
            >
              <MenuPage depth={0} raw={scrollable === false}>
                {children}
              </MenuPage>
            </AnchoredSurface>
            {openPages.map(({ page, depth }) => (
              <MenuFlyout
                key={page.id}
                page={page}
                depth={depth}
                anchorRef={getAnchor(page.id)}
                minWidth={minWidth}
                maxHeight={maxHeight}
                scrollable={scrollable}
                keyboardController={keyboardController}
                hasHardwareKeyboard={hasHardwareKeyboard}
                registerScrollView={registerScrollView}
                testID={testID ? `${testID}-${page.id}` : undefined}
              />
            ))}
          </>
        </MenuOverlay>
      </MenuKeyboardProvider>
    </MenuSurfaceContext.Provider>
  );
}

/**
 * A submenu's own floating surface. It keeps itself alive while the pointer is inside it —
 * without that, walking from the row into the flyout would cross the gap between them and
 * trigger the close it was travelling to avoid.
 */
function MenuFlyout({
  page,
  depth,
  anchorRef,
  minWidth,
  maxHeight,
  scrollable,
  keyboardController,
  hasHardwareKeyboard,
  registerScrollView,
  testID,
}: {
  page: MenuPageDefinition;
  depth: number;
  anchorRef: React.RefObject<View | null> | null;
  minWidth?: number;
  maxHeight?: number;
  scrollable?: boolean;
  keyboardController: MenuKeyboardController;
  hasHardwareKeyboard: boolean;
  registerScrollView: (depth: number, node: ScrollView | null) => void;
  testID?: string;
}): ReactElement | null {
  const menu = useMenuContext("MenuFlyout");
  const { hoverClose, cancelHoverClose } = useMenuSurface("MenuFlyout");
  const pageDepth = depth + 1;
  const handleClose = useCallback(() => menu.setOpen(false), [menu]);
  const handleHoverIn = useCallback(
    (event: PointerEvent) => {
      if (isHoverPointer(event)) cancelHoverClose();
    },
    [cancelHoverClose],
  );
  // A tap inside the flyout ends with the finger leaving it, which is not the pointer walking off.
  const handleHoverOut = useCallback(
    (event: PointerEvent) => {
      if (isHoverPointer(event)) hoverClose(depth);
    },
    [hoverClose, depth],
  );
  const handlePlaced = useCallback(() => {
    keyboardController.onPagePlaced(pageDepth, hasHardwareKeyboard, page.id);
  }, [hasHardwareKeyboard, keyboardController, page.id, pageDepth]);
  const setScrollViewRef = useCallback(
    (node: ScrollView | null) => registerScrollView(pageDepth, node),
    [pageDepth, registerScrollView],
  );

  useEffect(() => {
    return () => {
      keyboardController.onPageUnmounted(pageDepth, page.id);
    };
  }, [keyboardController, page.id, pageDepth]);

  if (!anchorRef) return null;

  const pageScrollable = page.fill === true ? false : (page.scrollable ?? scrollable);

  return (
    <AnchoredSurface
      open
      onClose={handleClose}
      anchorRect={null}
      anchorRef={anchorRef}
      side="right"
      flipHorizontal
      align="start"
      offset={-SUBMENU_OVERLAP}
      minWidth={minWidth}
      maxHeight={maxHeight}
      scrollable={Boolean(pageScrollable)}
      backdrop={false}
      onPointerEnter={handleHoverIn}
      onPointerLeave={handleHoverOut}
      onPlaced={handlePlaced}
      scrollViewRef={setScrollViewRef}
      testID={testID}
    >
      <MenuPage depth={pageDepth} raw={pageScrollable === false}>
        {page.content}
      </MenuPage>
    </AnchoredSurface>
  );
}

function MenuSheetSurface({
  children,
  pages = [],
  sheetTitle,
  sheetTrailing,
  scrollable,
  testID,
  keyboardFocusScope,
  onDismissed,
}: MenuSurfaceProps & { onDismissed: () => void }): ReactElement | null {
  const { height: windowHeight } = useWindowDimensions();
  const menu = useMenuContext("MenuSurface");
  const { value: surfaceValue } = useSubAnchors();
  const sheetDataSet = useMemo(
    () => (keyboardFocusScope ? { keyboardScope: keyboardFocusScope } : undefined),
    [keyboardFocusScope],
  );

  const handleClose = useCallback(() => menu.setOpen(false), [menu]);
  const { sheetRef, handleSheetChange, handleSheetDismiss } = useIsolatedBottomSheetVisibility({
    visible: menu.open,
    isEnabled: true,
    onClose: handleClose,
    // Android Back steps back through the pages before it closes the sheet.
    onBack: menu.goBack,
    onDismissed,
  });

  const openPageId = currentPageId(menu.path);
  const openPage = openPageId ? pages.find((page) => page.id === openPageId) : null;
  const depth = menu.path.length;
  const fillPage = openPage?.fill === true ? openPage : null;
  const listPage = openPage?.fill === true ? null : openPage;
  const pageScrollable = listPage ? (listPage.scrollable ?? scrollable) : scrollable;
  const isRawCanvas = !fillPage && pageScrollable === false;
  const maxDynamicContentSize = windowHeight * 0.8;
  const headerTitle = listPage ? listPage.title : sheetTitle;
  const onHeaderBack = listPage ? menu.goBack : null;
  const headerTrailing = listPage ? undefined : sheetTrailing;

  // The sheet's content is teleported out of this subtree, so both menu contexts have to be
  // rebuilt on the other side. Providing them around the modal instead would put them on the
  // wrong side of the portal and every item inside would throw. See `ContextBridge`.
  const contextBridge = useCallback<ContextBridge>(
    (content) => (
      <MenuContextProvider value={menu}>
        <MenuSurfaceContext.Provider value={surfaceValue}>
          <ActionCover name="paseo.menu">{content}</ActionCover>
        </MenuSurfaceContext.Provider>
      </MenuContextProvider>
    ),
    [menu, surfaceValue],
  );

  const renderSheetBody = () => {
    const activeChildren = listPage ? listPage.content : children;
    const activeDepth = listPage ? depth : 0;

    if (fillPage) {
      return (
        <MenuSheetFillFrame testID={testID ? `${testID}-${fillPage.id}` : undefined}>
          {fillPage.content}
        </MenuSheetFillFrame>
      );
    }

    if (isRawCanvas) {
      return (
        <MenuSheetCanvasBody
          headerTitle={headerTitle}
          onHeaderBack={onHeaderBack}
          headerTrailing={headerTrailing}
          depth={activeDepth}
          maxHeight={maxDynamicContentSize}
          dataSet={sheetDataSet}
          testID={testID}
        >
          {activeChildren}
        </MenuSheetCanvasBody>
      );
    }

    return (
      <MenuSheetScrollView dataSet={sheetDataSet} testID={testID}>
        {headerTitle ? (
          <MenuSheetHeader title={headerTitle} onBack={onHeaderBack} trailing={headerTrailing} />
        ) : null}
        <MenuPage depth={activeDepth}>{activeChildren}</MenuPage>
      </MenuSheetScrollView>
    );
  };

  return (
    <IsolatedBottomSheetModal
      ref={sheetRef}
      contextBridge={contextBridge}
      backgroundComponent={SheetBackground}
      handleComponent={SheetHandle}
      // Content-sized rather than fixed snap points: a pushed page is rarely the same height
      // as the page it replaced, and a fixed sheet would either clip it or leave dead space.
      // A fill page is the exception: it takes the height every full sheet has, and its own
      // content scrolls, so dragging it would fight that scroll.
      enableDynamicSizing={!fillPage}
      snapPoints={fillPage ? FULL_SHEET_SNAP_POINTS : undefined}
      enableContentPanningGesture={!fillPage}
      maxDynamicContentSize={maxDynamicContentSize}
      onChange={handleSheetChange}
      onDismiss={handleSheetDismiss}
      backdropOpacity={0.45}
      enablePanDownToClose
      // `interactive` rather than `extend`, which is what every other sheet in the app uses.
      // `extend` grows the sheet to its largest snap point, and with `enableDynamicSizing` that
      // point is the content's own height — so a short page does not grow, the keyboard comes up
      // over it, and the field you are typing into is behind the keys. `interactive` moves the
      // sheet up instead, which is the only thing a content-sized sheet can usefully do.
      keyboardBehavior="interactive"
      keyboardBlurBehavior="restore"
    >
      {renderSheetBody()}
    </IsolatedBottomSheetModal>
  );
}

/**
 * Raw bounded canvas inside a dynamic sheet (`scrollable={false}`). Hands scroll and padding
 * ownership to the content while keeping `BottomSheetScope` (so plugin `<ScrollView>` / `<FlatList>`
 * use Gorhom's gesture-integrated scrollers), `BottomSafeAreaInset` (clearing Android 3-button nav
 * and iOS home indicator once), and `MenuSheetHeader` fixed at the top.
 */
function MenuSheetCanvasBody({
  headerTitle,
  onHeaderBack,
  headerTrailing,
  depth,
  maxHeight,
  dataSet,
  testID,
  children,
}: {
  headerTitle?: string;
  onHeaderBack: (() => void) | null;
  headerTrailing?: ReactNode;
  depth: number;
  maxHeight: number;
  dataSet: { keyboardScope: KeyboardFocusScope } | undefined;
  testID?: string;
  children: ReactNode;
}): ReactElement {
  const {
    animatedDetentsState,
    animatedKeyboardState,
    animatedLayoutState,
    animatedPosition,
    enableDynamicSizing,
  } = useBottomSheetInternal();
  const attachContentDrag = useAttachSheetContentDrag();
  const { paddingStyle: sideInsetStyle, contentInsets } = useContentAreaFrameInsets();
  const safeAreaInsets = contentInsets;
  const [scrollCount, setScrollCount] = useState(0);
  const [intrinsicScrollMode, setIntrinsicScrollMode] = useState(false);
  const scrollCountRef = useRef(0);
  const scrollMeasuring = useSharedValue(false);
  const hasScrollView = scrollCount > 0;
  const hasHeader = Boolean(headerTitle);
  const metricsRef = useRef({
    frameHeight: null as number | null,
    bodyHeight: null as number | null,
    contentEndY: null as number | null,
    scrollLayoutHeight: null as number | null,
    scrollContentHeight: null as number | null,
    headerHeight: hasHeader ? (null as number | null) : 0,
    staticHeight: null as number | null,
    intrinsicScrollHeight: false,
    measuring: false,
  });

  useEffect(() => {
    if (!hasHeader) {
      metricsRef.current.headerHeight = 0;
    } else {
      metricsRef.current.headerHeight = null;
    }
  }, [hasHeader]);

  const canvasContentHeight = useSharedValue(0);

  const commitContentHeight = useCallback(
    (height: number) => {
      if (!enableDynamicSizing || !(height > 0)) return;
      canvasContentHeight.value = height;
      animatedLayoutState.modify((state) => {
        "worklet";
        state.contentHeight = height;
        return state;
      });
      metricsRef.current.measuring = false;
      scrollMeasuring.value = false;
    },
    [animatedLayoutState, canvasContentHeight, enableDynamicSizing, scrollMeasuring],
  );

  // MenuSheetCanvasBody owns animatedLayoutState.contentHeight for both static and scrollable
  // raw-canvas sheets. Guard against Gorhom BottomSheetScrollView's internal onContentSizeChange
  // setter writing raw row height without header/footer/viewport framing.
  useAnimatedReaction(
    () => animatedLayoutState.get().contentHeight,
    (layoutHeight) => {
      const owned = canvasContentHeight.value;
      if (enableDynamicSizing && owned > 0 && layoutHeight !== owned) {
        animatedLayoutState.modify((state) => {
          "worklet";
          state.contentHeight = owned;
          return state;
        });
      }
    },
    [animatedLayoutState, canvasContentHeight, enableDynamicSizing],
  );

  const tryCommitStatic = useCallback(() => {
    if (
      scrollCountRef.current > 0 &&
      (!metricsRef.current.intrinsicScrollHeight || metricsRef.current.measuring)
    ) {
      return;
    }
    const { headerHeight, staticHeight } = metricsRef.current;
    if (headerHeight === null || staticHeight === null) return;
    commitContentHeight(
      Math.min(
        maxHeight,
        resolveSheetCanvasStaticContentHeight({
          headerHeight,
          staticHeight,
          safeAreaBottom: safeAreaInsets.bottom,
        }),
      ),
    );
  }, [commitContentHeight, maxHeight, safeAreaInsets.bottom]);

  const tryCommitScroll = useCallback(() => {
    const {
      frameHeight,
      bodyHeight,
      contentEndY,
      scrollLayoutHeight,
      scrollContentHeight,
      intrinsicScrollHeight,
      measuring,
    } = metricsRef.current;
    // Once intrinsic mode settles, handleStaticLayout owns size changes (such as a growing
    // footer beside a fixed-height scroller) until the next remeasure pass. Re-assert canvas
    // height on scroller callbacks so Gorhom's content-size setter never takes over the sheet.
    if (intrinsicScrollHeight && !measuring) {
      tryCommitStatic();
      return;
    }
    if (
      frameHeight === null ||
      bodyHeight === null ||
      contentEndY === null ||
      scrollLayoutHeight === null ||
      scrollContentHeight === null
    ) {
      return;
    }
    const resolved = resolveSheetCanvasScrollContentHeight({
      frameHeight,
      bodyHeight,
      contentEndY,
      scrollLayoutHeight,
      scrollContentHeight,
      intrinsicScrollHeight,
      measuring,
    });
    if (resolved.intrinsicScrollHeight && !metricsRef.current.intrinsicScrollHeight) {
      metricsRef.current.staticHeight = null;
    }
    metricsRef.current.intrinsicScrollHeight = resolved.intrinsicScrollHeight;
    setIntrinsicScrollMode(resolved.intrinsicScrollHeight);
    commitContentHeight(resolved.height);
  }, [commitContentHeight, tryCommitStatic]);

  const measureEpochRef = useRef(0);
  const bodyRef = useRef<View | null>(null);
  const contentEndRef = useRef<View | null>(null);

  const measureContentEnd = useCallback(() => {
    if (scrollCountRef.current === 0) return;
    if (metricsRef.current.intrinsicScrollHeight && !metricsRef.current.measuring) return;
    const body = bodyRef.current;
    const marker = contentEndRef.current;
    if (!body || !marker) return;
    const epoch = measureEpochRef.current;
    marker.measureLayout(body, (_left, top) => {
      if (epoch !== measureEpochRef.current || scrollCountRef.current === 0) return;
      metricsRef.current.contentEndY = top;
      tryCommitScroll();
    });
  }, [tryCommitScroll]);

  const reportScrollMetrics = useMemo<SheetScrollMetricsReporter>(
    () => ({
      registerScroll() {
        scrollCountRef.current += 1;
        if (scrollCountRef.current === 1) {
          measureEpochRef.current += 1;
          metricsRef.current.intrinsicScrollHeight = false;
          metricsRef.current.staticHeight = null;
          metricsRef.current.measuring = true;
          scrollMeasuring.value = true;
          setIntrinsicScrollMode(false);
        }
        setScrollCount(scrollCountRef.current);
        return () => {
          scrollCountRef.current = Math.max(0, scrollCountRef.current - 1);
          if (scrollCountRef.current === 0) {
            measureEpochRef.current += 1;
            metricsRef.current.intrinsicScrollHeight = false;
            metricsRef.current.measuring = false;
            scrollMeasuring.value = false;
            setIntrinsicScrollMode(false);
          }
          setScrollCount(scrollCountRef.current);
        };
      },
      reportLayoutHeight(height: number) {
        metricsRef.current.scrollLayoutHeight = height;
        measureContentEnd();
        tryCommitScroll();
      },
      reportContentHeight(height: number) {
        metricsRef.current.scrollContentHeight = height;
        tryCommitScroll();
      },
      remeasure() {
        if (scrollCountRef.current === 0) return;
        measureEpochRef.current += 1;
        metricsRef.current.intrinsicScrollHeight = false;
        metricsRef.current.staticHeight = null;
        metricsRef.current.measuring = true;
        setIntrinsicScrollMode(false);
        if ((metricsRef.current.frameHeight ?? 0) < maxHeight - 1) {
          metricsRef.current.frameHeight = null;
          metricsRef.current.bodyHeight = null;
          metricsRef.current.contentEndY = null;
          // Retain the previous scrollLayoutHeight until reportLayoutHeight fires so switching to
          // automatic sizing at the same pixel height never leaves tryCommitScroll blocked.
          scrollMeasuring.value = true;
          return;
        }
        scrollMeasuring.value = true;
        measureContentEnd();
      },
    }),
    [maxHeight, measureContentEnd, scrollMeasuring, tryCommitScroll],
  );

  useEffect(() => {
    if (!hasScrollView && scrollCountRef.current === 0) {
      metricsRef.current.intrinsicScrollHeight = false;
      metricsRef.current.measuring = false;
      metricsRef.current.scrollLayoutHeight = null;
      metricsRef.current.scrollContentHeight = null;
      setIntrinsicScrollMode(false);
      tryCommitStatic();
    }
  }, [hasScrollView, tryCommitStatic]);

  const handleFrameLayout = useCallback(
    (event: LayoutChangeEvent) => {
      metricsRef.current.frameHeight = event.nativeEvent.layout.height;
      if (hasScrollView) tryCommitScroll();
    },
    [hasScrollView, tryCommitScroll],
  );

  const handleBodyLayout = useCallback(
    (event: LayoutChangeEvent) => {
      metricsRef.current.bodyHeight = event.nativeEvent.layout.height;
      if (hasScrollView) {
        measureContentEnd();
        tryCommitScroll();
      }
    },
    [hasScrollView, measureContentEnd, tryCommitScroll],
  );

  const handleContentEndLayout = useCallback(
    (event: LayoutChangeEvent) => {
      metricsRef.current.contentEndY = event.nativeEvent.layout.y;
      if (hasScrollView) tryCommitScroll();
    },
    [hasScrollView, tryCommitScroll],
  );

  const handleHeaderLayout = useCallback(
    (event: LayoutChangeEvent) => {
      metricsRef.current.headerHeight = event.nativeEvent.layout.height;
      tryCommitStatic();
    },
    [tryCommitStatic],
  );

  const handleStaticLayout = useCallback(
    (event: LayoutChangeEvent) => {
      metricsRef.current.staticHeight = event.nativeEvent.layout.height;
      tryCommitStatic();
    },
    [tryCommitStatic],
  );

  const scrollFrameAnimatedStyle = useAnimatedStyle(() => {
    if (!hasScrollView) return { height: undefined };
    const { containerHeight, handleHeight } = animatedLayoutState.get();
    const lowestDetentPosition = animatedDetentsState.get().detents?.[0];
    if (
      containerHeight <= 0 ||
      handleHeight < 0 ||
      lowestDetentPosition === undefined ||
      scrollMeasuring.value
    ) {
      return { height: maxHeight };
    }
    const keyboard = animatedKeyboardState.get();
    return {
      height: getBottomSheetVisibleContentHeight({
        containerHeight,
        handleHeight,
        contentPosition: animatedPosition.get(),
        lowestDetentPosition,
        keyboardHeight: keyboard.heightWithinContainer,
        isKeyboardVisible: keyboard.status === KEYBOARD_STATUS.SHOWN,
      }),
    };
  }, [
    animatedDetentsState,
    animatedKeyboardState,
    animatedLayoutState,
    animatedPosition,
    hasScrollView,
    maxHeight,
    scrollMeasuring,
  ]);

  const frameStyle = useMemo(
    () => [
      hasScrollView ? styles.rawSheetScrollFrame : styles.rawSheetFrameAuto,
      { maxHeight },
      hasScrollView ? { height: maxHeight } : undefined,
      scrollFrameAnimatedStyle,
    ],
    [hasScrollView, maxHeight, scrollFrameAnimatedStyle],
  );
  const useIntrinsicMeasure = !hasScrollView || intrinsicScrollMode;
  const insetStyle = useMemo(
    () => [hasScrollView ? styles.rawSheetFrameFilled : styles.rawSheetFrameAuto, sideInsetStyle],
    [hasScrollView, sideInsetStyle],
  );
  const bodyContainerStyle = hasScrollView ? styles.rawSheetBodyFilled : styles.rawSheetBodyClipped;
  const staticMeasureStyle = useIntrinsicMeasure
    ? styles.rawStaticMeasure
    : styles.rawSheetBodyFilled;

  // Keep the same React element tree mounted across !hasScrollView <-> hasScrollView so lazily
  // revealing a ScrollView/FlatList inside an open popover never remounts plugin state.
  const content = (
    <Animated.View style={frameStyle}>
      <SafeAreaInsetsContext.Provider value={contentInsets}>
        <BottomSafeAreaInset
          dataSet={dataSet}
          onLayout={handleFrameLayout}
          style={insetStyle}
          testID={testID ? `${testID}-content` : undefined}
        >
          {headerTitle ? (
            <View onLayout={handleHeaderLayout}>
              <MenuSheetHeader
                title={headerTitle}
                onBack={onHeaderBack}
                trailing={headerTrailing}
              />
            </View>
          ) : null}
          {/* The style changes when a plugin mounts a scroller. Unless the native view stays, that moves
          a focused field to another parent, and the field loses its focus. */}
          <View
            ref={bodyRef}
            collapsable={false}
            onLayout={handleBodyLayout}
            style={bodyContainerStyle}
          >
            <View
              onLayout={useIntrinsicMeasure ? handleStaticLayout : undefined}
              style={staticMeasureStyle}
            >
              <MenuPage
                depth={depth}
                raw={useIntrinsicMeasure ? true : "fill"}
                contentEndRef={contentEndRef}
                onContentEndLayout={handleContentEndLayout}
              >
                {children}
              </MenuPage>
            </View>
          </View>
        </BottomSafeAreaInset>
      </SafeAreaInsetsContext.Provider>
    </Animated.View>
  );

  if (!attachContentDrag) return content;

  return (
    <BottomSheetScope
      attachContentDrag={attachContentDrag}
      reportScrollMetrics={reportScrollMetrics}
    >
      {content}
    </BottomSheetScope>
  );
}

function MenuSheetFillFrame({ testID, children }: { testID?: string; children: ReactNode }) {
  const { paddingStyle, contentInsets } = useContentAreaFrameInsets();
  const frameStyle = useMemo(() => [styles.fillPage, paddingStyle], [paddingStyle]);
  return (
    <View style={frameStyle} testID={testID}>
      <SafeAreaInsetsContext.Provider value={contentInsets}>
        {children}
      </SafeAreaInsetsContext.Provider>
    </View>
  );
}

/**
 * Rendered on the far side of the sheet's portal so it clears the screen's bottom inset and
 * horizontal `contentArea`, not the ones left where the menu was opened: inside a sheet tab, none is.
 */
function MenuSheetScrollView({
  dataSet,
  testID,
  children,
}: {
  dataSet: { keyboardScope: KeyboardFocusScope } | undefined;
  testID?: string;
  children: ReactNode;
}) {
  const { padding, contentInsets } = useContentAreaFrameInsets();
  const contentStyle = useMemo(
    () => ({
      paddingBottom: getMenuSheetBottomPadding({
        safeAreaBottom: contentInsets.bottom,
        breathingRoom: SPACING[1],
      }),
      paddingLeft: padding.left,
      paddingRight: padding.right,
    }),
    [contentInsets.bottom, padding.left, padding.right],
  );
  return (
    <BottomSheetScrollView
      dataSet={dataSet}
      contentContainerStyle={contentStyle}
      keyboardShouldPersistTaps="handled"
      showsVerticalScrollIndicator={false}
      testID={testID ? `${testID}-content` : undefined}
    >
      <SafeAreaInsetsContext.Provider value={contentInsets}>
        {children}
      </SafeAreaInsetsContext.Provider>
    </BottomSheetScrollView>
  );
}

function MenuSheetHeader({
  title,
  onBack,
  trailing = null,
}: {
  title: string;
  onBack: (() => void) | null;
  trailing?: ReactNode;
}): ReactElement {
  const { t } = useTranslation();
  return (
    <View style={styles.sheetHeader}>
      {onBack ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("common.back")}
          hitSlop={8}
          onPress={onBack}
          style={styles.sheetBackButton}
          testID="menu-sheet-back"
        >
          <ThemedChevronLeft size={18} uniProps={mutedIconMapping} />
        </Pressable>
      ) : null}
      <Text style={styles.sheetTitle} numberOfLines={1}>
        {title}
      </Text>
      {trailing ? <View style={styles.sheetTrailing}>{trailing}</View> : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  fillPage: {
    flex: 1,
    minHeight: 0,
  },
  rawSheetFrameAuto: {
    flexShrink: 1,
    minHeight: 0,
  },
  rawSheetScrollFrame: {
    minHeight: 0,
    overflow: "hidden",
  },
  rawSheetFrameFilled: {
    flex: 1,
    minHeight: 0,
  },
  rawSheetBodyFilled: {
    flex: 1,
    minHeight: 0,
  },
  rawSheetBodyClipped: {
    flexShrink: 1,
    minHeight: 0,
    overflow: "hidden",
  },
  rawStaticMeasure: {
    flexShrink: 0,
  },
  sheetHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    paddingTop: theme.spacing[1],
    paddingBottom: theme.spacing[3],
  },
  sheetTrailing: {
    flex: 1,
    flexDirection: "row",
    justifyContent: "flex-end",
  },
  sheetBackButton: {
    width: 24,
    height: 24,
    alignItems: "center",
    justifyContent: "center",
  },
  sheetTitle: {
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foreground,
    flexShrink: 1,
  },
}));

export { isSubPageOpen };
