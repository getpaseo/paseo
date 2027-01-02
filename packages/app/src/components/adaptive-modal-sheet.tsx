import { ActionScope } from "@/actions";
import { useOverlayRegistration, type KeyboardInputEvent } from "@/keyboard";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ComponentProps, ReactNode, Ref } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { Keyboard, Platform, type ScrollView as RNScrollView, Text, View } from "react-native";
import type {
  DimensionValue,
  StyleProp,
  TextInputProps,
  TextStyle,
  ViewProps,
  ViewStyle,
} from "react-native";
import { StyleSheet, useUnistyles, withUnistyles } from "react-native-unistyles";
import { useIsCompactFormFactor } from "@/constants/layout";
import { getOverlayRoot, OverlayLayerProvider, useGlobalOverlayLayer } from "../lib/overlay-root";
import {
  BottomSheetHandle,
  useBottomSheetGestureHandlers,
  type BottomSheetBackgroundProps,
} from "@gorhom/bottom-sheet";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated from "react-native-reanimated";
import Search from "lucide-react-native/icons/search";
import {
  IsolatedBottomSheetModal,
  SheetVisibleFrame,
  type ContextBridge,
  useBottomSheetSafeAreaPaddingStyle,
  useIsolatedBottomSheetVisibility,
} from "@/components/ui/isolated-bottom-sheet-modal";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { ScrollView } from "@/components/ui/scroll-view";
import { useSheetReveal, type SheetReveal } from "@/components/ui/sheet-reveal";
import { useDragScrollContainer } from "@/dnd";
import { isWeb } from "@/constants/platform";
import { BottomSafeAreaInset } from "@/components/ui/bottom-safe-area-inset";
import { EditingTextInput, type EditingTextInputHandle } from "@/components/ui/text-input";
import { useDismissibleOverlay } from "@/components/ui/overlay-dismissal";
import { TITLE_GAP } from "@/components/ui/control-geometry";
import {
  DialogFadeOverlay,
  useDialogLifetime,
  type DialogLifetime,
} from "@/components/ui/dialog-fade";
import { DismissBackdrop } from "@/components/ui/dismiss-backdrop";
import {
  IconButtonChromeProvider,
  iconButtonChromeHang,
  mutedIconColorMapping,
  useIconButtonChromeGlyphSize,
} from "@/components/ui/icon-button-chrome";
import { Icon, type IconSource } from "@/components/ui/icon";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { ToolbarPill, useToolbarStyle } from "@/components/ui/toolbar-chrome";

// Horizontal indent token shared by the sheet header (title, back arrow,
// leading icon, search input icon) and any row primitive rendered inside the
// sheet body. Rows whose leading icon should line up with the header must
// match this padding.
export const SHEET_HORIZONTAL_PADDING_SCALE = 6;

/** The one height a sheet takes when it shows a whole pane rather than sizing to its content. */
export const FULL_SHEET_SNAP_POINTS = ["92%"];

export interface SheetHeaderSearch {
  onChange: (value: string) => void;
  onFocus?: () => void;
  onBlur?: () => void;
  resetKey?: string | number;
  placeholder?: string;
  autoFocus?: boolean;
  inputRef?: React.RefObject<EditingTextInputHandle | null>;
  role?: TextInputProps["role"];
  ariaControls?: string;
  ariaExpanded?: boolean;
  ariaActiveDescendant?: string;
  testID?: string;
}

/**
 * One step back inside the sheet, such as from a page to the one before it. Android Back takes
 * this step too, and closes the sheet only when the header has no back.
 */
export interface SheetHeaderBack {
  onPress: () => void;
  label?: string;
  accessibilityLabel?: string;
}

export interface SheetHeader {
  title: string;
  titleTestID?: string;
  /** A control drawn right after a sheet's title, taking no height of its own. */
  titleAccessory?: ReactNode;
  subtitle?: ReactNode;
  back?: SheetHeaderBack;
  leading?: ReactNode;
  actions?: ReactNode;
  search?: SheetHeaderSearch;
}

const SCROLL_CONTENT_GROW = { flexGrow: 1 };
// Header buttons hang by how far their frame reaches past the glyph, so the edge glyphs sit on the
// content rail and a 44pt touch frame does not grow the row.
const HEADER_BUTTON_HANG = iconButtonChromeHang("large");
const NATIVE_DIALOG_SNAP_POINTS = ["100%"];
const DESKTOP_BACKDROP_COLOR = "rgba(0,0,0,0.55)";

const styles = StyleSheet.create((theme) => ({
  nativeDialogSurface: {
    flex: 1,
  },
  nativeDialogBackground: {
    backgroundColor: "transparent",
  },
  desktopOverlay: {
    ...StyleSheet.absoluteFill,
    pointerEvents: "auto" as const,
  },
  desktopLayer: {
    ...StyleSheet.absoluteFill,
    justifyContent: "center",
    alignItems: "center",
    padding: theme.spacing[6],
  },
  desktopLayerTop: {
    ...StyleSheet.absoluteFill,
    alignItems: "center",
    padding: theme.spacing[6],
  },
  // With the card's `maxHeight` this leaves room below it.
  desktopTopSpace: {
    height: "10%",
    flexShrink: 0,
    pointerEvents: "none" as const,
  },
  desktopCard: {
    overflow: "hidden",
    width: "100%",
    maxWidth: 520,
    maxHeight: "85%",
    flexShrink: 1,
    minHeight: 0,
    backgroundColor: theme.colors.surface0,
    borderRadius: theme.borderRadius.xl,
    borderWidth: 1,
    borderColor: theme.colors.borderAccent,
  },
  headerContainer: {
    borderBottomWidth: 1,
    borderBottomColor: theme.colors.border,
  },
  // One height for every sheet header whatever its buttons; a hung 44pt touch frame fits inside it.
  headerRow: {
    minHeight: 64,
    paddingHorizontal: theme.spacing[SHEET_HORIZONTAL_PADDING_SCALE],
    paddingVertical: theme.spacing[4],
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  headerBack: {
    marginVertical: HEADER_BUTTON_HANG,
    marginLeft: HEADER_BUTTON_HANG,
  },
  headerLeadingSlot: {
    alignItems: "center",
    justifyContent: "center",
  },
  titleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: TITLE_GAP,
    minWidth: 0,
  },
  titleInRow: {
    flexShrink: 1,
  },
  // The title takes the room the buttons leave and truncates; the buttons never shrink.
  headerTitleGroup: {
    flex: 1,
    gap: theme.spacing[1],
    minWidth: 0,
  },
  title: {
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
  },
  subtitle: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  headerTrailing: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    flexShrink: 0,
  },
  headerTrailingHang: {
    marginVertical: HEADER_BUTTON_HANG,
    marginRight: HEADER_BUTTON_HANG,
  },
  // Without a header the close button floats over the card's top-right corner.
  floatingClose: {
    position: "absolute",
    top: theme.spacing[4],
    right: theme.spacing[4],
  },
  searchRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[SHEET_HORIZONTAL_PADDING_SCALE],
    paddingBottom: theme.spacing[3],
  },
  // Inline variants for InlineHeaderView inside the desktop Combobox popover.
  // Horizontal padding matches the model picker's row indent: the picker uses
  // children mode (desktopChildrenScrollContent, no scroll padding), so the
  // row content starts at item.paddingHorizontal = spacing[3].
  // The search row below owns the gap under the title: the input already
  // carries its own vertical padding, so a paddingBottom here would stack on
  // top of two more and push the title far off the field.
  inlineHeaderRow: {
    paddingHorizontal: theme.spacing[3],
    paddingTop: theme.spacing[2],
    paddingBottom: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  inlineSearchRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
    borderBottomWidth: 1,
    borderBottomColor: theme.colors.border,
  },
  inlineTitle: {
    flex: 1,
    minWidth: 0,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foreground,
  },
  searchInput: {
    flex: 1,
    paddingVertical: theme.spacing[2],
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    outlineWidth: 0,
    outlineColor: "transparent",
  },
  desktopScrollContainer: {
    // Grows only when the card has an explicit `desktopHeight`; a content-sized
    // card has nothing to grow into. Without it a fixed-height card with short
    // content leaves the footer stranded in the middle.
    flexGrow: 1,
    flexShrink: 1,
    minHeight: 0,
    position: "relative",
  },
  desktopScroll: {
    flexShrink: 1,
    minHeight: 0,
  },
  // The sheet's content inset — one definition for every presentation, always
  // applied through <SheetContent />.
  sheetContent: {
    padding: theme.spacing[SHEET_HORIZONTAL_PADDING_SCALE],
    gap: theme.spacing[4],
  },
  contentGrow: {
    flexGrow: 1,
  },
  compactStaticContent: {
    flex: 1,
    minHeight: 0,
  },
  bottomSheetVisibleScroll: {
    flex: 1,
    minHeight: 0,
  },
  desktopStaticContent: {
    flexShrink: 1,
    minHeight: 0,
  },
  footer: {
    paddingHorizontal: theme.spacing[SHEET_HORIZONTAL_PADDING_SCALE],
    paddingVertical: theme.spacing[3],
    borderTopWidth: 1,
    borderTopColor: theme.colors.border,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
  },
}));

/** The compact sheet's surface: Gorhom's `backgroundComponent` for every bottom sheet. */
export function SheetBackground({ style }: BottomSheetBackgroundProps) {
  const { theme } = useUnistyles();
  const combinedStyle = useMemo(
    () => [
      style,
      {
        backgroundColor: theme.colors.surface0,
        borderTopLeftRadius: theme.borderRadius["2xl"],
        borderTopRightRadius: theme.borderRadius["2xl"],
      },
    ],
    [style, theme.colors.surface0, theme.borderRadius],
  );
  return <Animated.View pointerEvents="none" style={combinedStyle} />;
}

const ThemedBottomSheetHandle = withUnistyles(BottomSheetHandle, (theme) => ({
  indicatorStyle: { backgroundColor: theme.colors.palette.zinc[600] },
}));

/** The compact sheet's drag handle: Gorhom's `handleComponent` for every bottom sheet. */
export function SheetHandle({
  // Gorhom passes `indicatorStyle={undefined}`, which would override the themed indicator.
  indicatorStyle: _indicatorStyle,
  ...props
}: ComponentProps<typeof BottomSheetHandle>) {
  return <ThemedBottomSheetHandle {...props} />;
}

/**
 * Content that drags the sheet the way its handle does. A sheet whose body scrolls on its own
 * turns content panning off and wraps its header in this, so the header still pulls it down.
 * Render it inside the sheet's content.
 */
export function SheetDragArea({ children }: { children: ReactNode }) {
  const { handlePanGestureHandler } = useBottomSheetGestureHandlers();
  const gesture = useMemo(
    () =>
      Gesture.Pan()
        .shouldCancelWhenOutside(false)
        .runOnJS(false)
        .onStart(handlePanGestureHandler.handleOnStart)
        .onChange(handlePanGestureHandler.handleOnChange)
        .onEnd(handlePanGestureHandler.handleOnEnd)
        .onFinalize(handlePanGestureHandler.handleOnFinalize),
    [handlePanGestureHandler],
  );
  return (
    <GestureDetector gesture={gesture}>
      <View>{children}</View>
    </GestureDetector>
  );
}

/**
 * A compact sheet's content area that reaches the bottom of the screen. It owns the system
 * navigation inset: it pads it once and tells its content none is left, so content that pads the
 * inset itself, like the composer dock, sits the same in a sheet as in a tab.
 */
export function SheetBottomInset(props: ViewProps) {
  return <BottomSafeAreaInset {...props} />;
}

/**
 * The sheet body, indented to the sheet's content inset.
 *
 * The inset lives on a real `View` and never on a scroller's
 * `contentContainerStyle`: that is a library prop, not the `style` prop
 * Unistyles registers, so a themed inset handed to a third-party scroller such
 * as `BottomSheetScrollView` silently resolves to nothing on web — which is how
 * the compact sheet ended up rendering its cards flush to the screen edges. See
 * docs/unistyles.md "Main Gotcha: contentContainerStyle".
 */
function SheetContent({
  ref,
  style,
  children,
}: {
  ref?: Ref<View>;
  style: StyleProp<ViewStyle>;
  children: ReactNode;
}) {
  return (
    <View ref={ref} collapsable={false} style={[styles.sheetContent, style]}>
      {children}
    </View>
  );
}

const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);

/**
 * The one icon button of a sheet header: the back arrow, the close X, and every action passed
 * through `SheetHeader.actions`. Inside a header it takes the header island's chrome, so all of them
 * share one frame, glyph, colour and hover. `busy` swaps the glyph for a spinner and holds presses.
 */
export function SheetHeaderIconButton({
  icon,
  label,
  onPress,
  busy = false,
  disabled = false,
  testID,
}: {
  icon: IconSource;
  /** The accessible name, also shown as the desktop tooltip. */
  label: string;
  onPress: () => void;
  busy?: boolean;
  disabled?: boolean;
  testID?: string;
}) {
  const compact = useIsCompactFormFactor();
  const glyphSize = useIconButtonChromeGlyphSize("large", compact);
  return (
    <ToolbarButton
      label={label}
      compact={compact}
      disabled={disabled || busy}
      onPress={onPress}
      testID={testID}
    >
      {busy ? (
        <ThemedLoadingSpinner size={glyphSize} uniProps={mutedIconColorMapping} />
      ) : (
        <Icon source={icon} bareSize="md" />
      )}
    </ToolbarButton>
  );
}

/** The header's overflow trigger. Place it inside the `DropdownMenu` that holds its rows. */
export function SheetHeaderMenuButton({
  icon,
  label,
  disabled = false,
  testID,
}: {
  icon: IconSource;
  /** The accessible name, also shown as the desktop tooltip. */
  label: string;
  disabled?: boolean;
  testID?: string;
}) {
  const compact = useIsCompactFormFactor();
  return (
    <ToolbarButton kind="menu" label={label} compact={compact} disabled={disabled} testID={testID}>
      <Icon source={icon} bareSize="md" />
    </ToolbarButton>
  );
}

function SheetHeaderBackButton({ back }: { back: SheetHeaderBack }) {
  const { t } = useTranslation();
  const toolbarStyle = useToolbarStyle();
  const button = (
    <ToolbarPill floating={false} testID="sheet-header-back-pill">
      <SheetHeaderIconButton
        icon="back"
        label={back.accessibilityLabel ?? back.label ?? t("common.actions.back")}
        onPress={back.onPress}
        testID="sheet-header-back"
      />
    </ToolbarPill>
  );
  if (toolbarStyle === "pill") return button;
  return <View style={styles.headerBack}>{button}</View>;
}

/** A plain-text header subtitle: one muted line under the title that truncates, never the title. */
export function SheetHeaderSubtitle({ text, testID }: { text: string; testID?: string }) {
  return (
    <Text style={styles.subtitle} numberOfLines={1} testID={testID}>
      {text}
    </Text>
  );
}

/** The header's title, followed by the control that belongs to it. The title truncates first. */
function SheetHeaderTitle({ header, style }: { header: SheetHeader; style: StyleProp<TextStyle> }) {
  const inRowStyle = useMemo(() => [style, styles.titleInRow], [style]);
  const title = (
    <Text
      style={header.titleAccessory ? inRowStyle : style}
      numberOfLines={1}
      testID={header.titleTestID}
    >
      {header.title}
    </Text>
  );
  if (!header.titleAccessory) return title;
  return (
    <View style={styles.titleRow}>
      {title}
      {/* It is the title's, so it is not sized as one of the header's buttons. */}
      <IconButtonChromeProvider value="default">{header.titleAccessory}</IconButtonChromeProvider>
    </View>
  );
}

export function SheetHeaderView({
  header,
  onClose,
  showCloseButton = true,
  testID,
  closeTestID,
}: {
  header: SheetHeader;
  onClose: () => void;
  showCloseButton?: boolean;
  testID?: string;
  closeTestID?: string;
}) {
  const { theme } = useUnistyles();
  const { t } = useTranslation();
  const titleStyle = useMemo(
    () => [styles.title, { color: theme.colors.foreground }],
    [theme.colors.foreground],
  );
  const search = header.search;
  const handleSearchChange = useCallback(
    (value: string) => {
      search?.onChange(value);
    },
    [search],
  );

  const toolbarStyle = useToolbarStyle();

  return (
    <View style={styles.headerContainer} testID={testID}>
      <IconButtonChromeProvider value="header-island">
        <View style={styles.headerRow}>
          {header.back ? <SheetHeaderBackButton back={header.back} /> : null}
          {header.leading ? <View style={styles.headerLeadingSlot}>{header.leading}</View> : null}
          <View style={styles.headerTitleGroup}>
            <SheetHeaderTitle header={header} style={titleStyle} />
            {header.subtitle}
          </View>
          <View
            style={[
              styles.headerTrailing,
              !(toolbarStyle === "pill" && showCloseButton) && styles.headerTrailingHang,
            ]}
          >
            {header.actions}
            {showCloseButton ? (
              <ToolbarPill floating={false} testID="sheet-header-close-pill">
                <SheetHeaderIconButton
                  icon="close"
                  label={t("common.actions.close")}
                  onPress={onClose}
                  testID={closeTestID}
                />
              </ToolbarPill>
            ) : null}
          </View>
        </View>
      </IconButtonChromeProvider>
      {search ? (
        <View style={styles.searchRow}>
          <Search size={theme.iconSize.md} color={theme.colors.foregroundMuted} />
          <EditingTextInput
            ref={search.inputRef}
            style={styles.searchInput}
            placeholder={search.placeholder ?? t("common.actions.search")}
            resetKey={search.resetKey}
            onChangeText={handleSearchChange}
            onFocus={search.onFocus}
            onBlur={search.onBlur}
            autoCapitalize="none"
            autoCorrect={false}
            autoFocus={search.autoFocus}
            testID={search.testID}
          />
        </View>
      ) : null}
    </View>
  );
}

export function InlineHeaderView({ header }: { header: SheetHeader }) {
  const { theme } = useUnistyles();
  const { t } = useTranslation();
  const hasInlineRow = Boolean(header.back || header.leading || header.actions);
  if (!hasInlineRow && !header.search) return null;
  return (
    <View>
      {hasInlineRow ? (
        <IconButtonChromeProvider value="header-island">
          <View style={styles.inlineHeaderRow}>
            {header.back ? <SheetHeaderBackButton back={header.back} /> : null}
            {header.leading ? <View style={styles.headerLeadingSlot}>{header.leading}</View> : null}
            <Text style={styles.inlineTitle} numberOfLines={1} testID={header.titleTestID}>
              {header.title}
            </Text>
            {header.actions ? (
              <View style={[styles.headerTrailing, styles.headerTrailingHang]}>
                {header.actions}
              </View>
            ) : null}
          </View>
        </IconButtonChromeProvider>
      ) : null}
      {header.search ? (
        <View style={styles.inlineSearchRow}>
          <Search size={theme.iconSize.sm} color={theme.colors.foregroundMuted} />
          <EditingTextInput
            ref={header.search.inputRef}
            style={styles.searchInput}
            placeholder={header.search.placeholder ?? t("common.actions.search")}
            resetKey={header.search.resetKey}
            onChangeText={header.search.onChange}
            onFocus={header.search.onFocus}
            onBlur={header.search.onBlur}
            autoCapitalize="none"
            autoCorrect={false}
            autoFocus={header.search.autoFocus}
            role={header.search.role}
            aria-controls={header.search.ariaControls}
            aria-expanded={header.search.ariaExpanded}
            aria-activedescendant={header.search.ariaActiveDescendant}
            testID={header.search.testID}
          />
        </View>
      ) : null}
    </View>
  );
}

/**
 * The sheet's action row: a top border, the sheet's side inset, and children spread across it.
 * The sheet draws it for `footer`; a body that splits into panes renders it at the bottom of one.
 */
export function SheetFooter({
  style,
  children,
}: {
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
}) {
  return <View style={[styles.footer, style]}>{children}</View>;
}

type DesktopAnchor = "center" | "top";

interface AdaptiveModalSheetBaseProps {
  /**
   * The title row with the close button. Leave it out when the body draws its own chrome, such as
   * a full-height side rail: the desktop card then floats the close button over its top-right
   * corner, and the compact sheet closes from its handle.
   */
  header?: SheetHeader;
  /**
   * Leave out the header's close button when `header.back` is the only way out, as for a sheet
   * that stands in for a page of the surface beneath it. Escape still closes the sheet.
   */
  showCloseButton?: boolean;
  visible: boolean;
  onClose: () => void;
  /**
   * False while the sheet must stay open, such as a request in flight whose answer the sheet shows:
   * the close button, backdrop, drag, Back and Escape all do nothing. Default true.
   */
  dismissible?: boolean;
  /** Disable swipe-down and auto backdrop/Back dismiss so `onClose` can confirm before dismissal. */
  preventAutoDismiss?: boolean;
  onDismiss?: () => void;
  children: ReactNode;
  /** Sticky footer rendered below the scrollable content. */
  footer?: ReactNode;
  footerContainerStyle?: StyleProp<ViewStyle>;
  /** Keep the body viewport stable during movement when the footer is separate. */
  stableFooterViewport?: boolean;
  snapPoints?: string[];
  testID?: string;
  /** Override the max width of the desktop card. */
  desktopMaxWidth?: number;
  /**
   * `top` holds the desktop card's top edge while its content grows and shrinks, for a sheet whose
   * choices reveal more under them. The default keeps the card centered.
   */
  desktopAnchor?: DesktopAnchor;
  /** Scrolls the body to something in it the user has to see. */
  bodyRef?: Ref<SheetReveal>;
  presentation?: "push" | "replace";
  /** Full body viewport below the header, including space beyond the content. */
  bodyStyle?: StyleProp<ViewStyle>;
  /** Layout intent for the sheet body, composed over the sheet's own content inset. */
  contentStyle?: StyleProp<ViewStyle>;
  /** Re-establishes caller-owned contexts inside the native or compact sheet portal. */
  contextBridge?: ContextBridge | null;
  /**
   * Keys the body handles while the sheet is the top overlay, such as list navigation. Return true
   * from `onKeyDown` to claim the key. Escape closes the sheet unless the body lists it and claims it.
   */
  keyboard?: SheetKeyboard;
  /**
   * Pass `container` for a sheet that opens without the user asking, such as a prompt from another
   * device. The desktop card then takes focus itself instead of its first button, so keys typed
   * for the screen beneath cannot press Close.
   */
  initialFocus?: "first-control" | "container";
}

type AdaptiveModalSheetScrollProps =
  | {
      /** Whether the host supplies the scroll container. Caller-owned lists still share sheet gestures. */
      scrollable?: true;
      /** Bound an author-owned list without changing content-sized first-party dialogs. */
      desktopHeight?: DimensionValue;
    }
  | {
      scrollable: false;
      /**
       * Required when `scrollable={false}`: pass a definite height (e.g. `"80%"`, `"50%"`, `560`)
       * whenever the body uses `flex: 1` (lists, scrollers, filling inputs) so native Yoga does
       * not collapse it to `0pt` on wide tablets. Pass `"auto"` only for intrinsically-sized
       * content.
       */
      desktopHeight: DimensionValue;
    }
  | {
      /** Dynamic toggle (e.g. virtualized list vs content-sized fallback). Caller owns desktopHeight. */
      scrollable: boolean;
      desktopHeight: DimensionValue | undefined;
    };

export type AdaptiveModalSheetProps = AdaptiveModalSheetBaseProps & AdaptiveModalSheetScrollProps;

export interface SheetKeyboard {
  keys: readonly string[];
  onKeyDown: (event: KeyboardInputEvent) => boolean;
}

/**
 * The compact sheet's body. It renders on the far side of the sheet's portal so `SheetVisibleFrame`
 * and `useBottomSheetSafeAreaPaddingStyle` read the screen's bottom inset, not the one left where
 * the sheet was opened: inside a sheet tab, none is.
 */
function CompactSheetBody({
  header,
  showCloseButton,
  onClose,
  testID,
  footer,
  scrollable,
  bodyRef,
  bodyStyle,
  contentStyle,
  stableFooterViewport,
  children,
}: {
  header?: SheetHeader;
  showCloseButton: boolean;
  onClose: () => void;
  testID?: string;
  footer: ReactNode;
  scrollable: boolean;
  bodyRef?: Ref<SheetReveal>;
  bodyStyle?: StyleProp<ViewStyle>;
  contentStyle?: StyleProp<ViewStyle>;
  stableFooterViewport?: boolean;
  children: ReactNode;
}) {
  // Safe-area clearance is owned on the UI thread in lockstep with `SheetVisibleFrame`'s keyboard
  // height: `SheetVisibleFrame` pads the frame whenever a footer or non-scrollable body is shown,
  // while a scrollable body without a footer pads its scroll content so items scroll behind the
  // system bar and still clear it at rest.
  const bodyClearanceStyle = useBottomSheetSafeAreaPaddingStyle(scrollable && !footer);
  const scrollRef = useRef<RNScrollView>(null);
  const { viewportRef, contentRef } = useSheetReveal(bodyRef, scrollRef);
  const { scrollProps: dragScrollProps, ScrollScope } = useDragScrollContainer({
    scrollRef,
    axis: "vertical",
    disabled: !scrollable,
  });
  return (
    <SheetVisibleFrame
      footer={footer}
      safeAreaInset={scrollable ? "footer" : "frame"}
      stableViewport={stableFooterViewport}
    >
      {header ? (
        <SheetHeaderView
          header={header}
          onClose={onClose}
          showCloseButton={showCloseButton}
          testID={testID}
        />
      ) : null}
      <View ref={viewportRef} collapsable={false} style={[styles.compactStaticContent, bodyStyle]}>
        {scrollable ? (
          <ScrollView
            ref={scrollRef}
            {...dragScrollProps}
            style={styles.bottomSheetVisibleScroll}
            contentContainerStyle={SCROLL_CONTENT_GROW}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
          >
            <ScrollScope>
              <Animated.View style={[SCROLL_CONTENT_GROW, bodyClearanceStyle]}>
                <SheetContent ref={contentRef} style={[styles.contentGrow, contentStyle]}>
                  {children}
                </SheetContent>
              </Animated.View>
            </ScrollScope>
          </ScrollView>
        ) : (
          <View style={styles.compactStaticContent}>
            <SheetContent style={[styles.compactStaticContent, contentStyle]}>
              {children}
            </SheetContent>
          </View>
        )}
      </View>
    </SheetVisibleFrame>
  );
}

const MAX_LIFTABLE_SNAP_PERCENT = 50;

// A single short snap point cannot extend above the Android keyboard, so lift the sheet by the
// keyboard inset instead. Tall sheets would reach the window top and put the handle under the
// status bar, so they keep `extend`.
export function getCompactSheetKeyboardBehavior(
  snapPoints: readonly string[],
  platform: typeof Platform.OS = Platform.OS,
) {
  if (platform !== "android" || snapPoints.length !== 1) return "extend";
  const percent = /^(\d+(?:\.\d+)?)%$/.exec(snapPoints[0]);
  const isShort = percent !== null && Number(percent[1]) <= MAX_LIFTABLE_SNAP_PERCENT;
  return isShort ? "interactive" : "extend";
}

/**
 * What a sheet looks like follows the screen, and where it is hosted follows the platform. A
 * compact screen shows a bottom sheet and a wide one a centered dialog, on every platform. Wherever
 * there is no DOM to portal into, and for every bottom sheet, the host is the app-wide sheet stack:
 * a dialog rendered into a root-owned native modal cannot present over another native dialog.
 *
 * `back` is what a Back press does when the header has no back step of its own: a bottom sheet is
 * dismissed where it is, while a dialog is closed through its owner so the fade can run first.
 */
export interface DialogPresentation {
  surface: "sheet" | "dialog";
  host: "stack" | "portal";
  back: "dismiss" | "close";
}

export function getDialogPresentation({
  isCompact,
  hasDom,
}: {
  isCompact: boolean;
  hasDom: boolean;
}): DialogPresentation {
  return {
    surface: isCompact ? "sheet" : "dialog",
    host: hasDom && !isCompact ? "portal" : "stack",
    back: isCompact ? "dismiss" : "close",
  };
}

export function AdaptiveModalSheet(props: AdaptiveModalSheetProps) {
  // Only a web portal escapes a hidden panel, so only web has a presentation to take down.
  const panelActive = useRetainedPanelActive({ subscribe: isWeb });
  const isCompact = useIsCompactFormFactor();
  const { visible, onClose, onDismiss } = props;
  const layout = getDialogPresentation({
    isCompact,
    hasDom: isWeb && typeof document !== "undefined",
  });
  const [mounted, setMounted] = useState(panelActive && visible);
  const dismissalPending = useRef(false);

  if (panelActive && visible && !mounted) {
    setMounted(true);
  }
  if (!panelActive && mounted) {
    setMounted(false);
  }

  const reportDismissal = useCallback(() => {
    if (!dismissalPending.current) return;
    dismissalPending.current = false;
    onDismiss?.();
  }, [onDismiss]);

  const finishDismissal = useCallback(() => {
    setMounted(false);
    reportDismissal();
  }, [reportDismissal]);

  // A dialog is dismissed once it has faded out. It can stay on screen after that, held to keep
  // the dim up for a dialog above it, so what it reports and when it unmounts are separate.
  const handleFadedOut = useCallback(() => {
    if (layout.host === "portal") setMounted(false);
    reportDismissal();
  }, [layout.host, reportDismissal]);
  const dialog = useDialogLifetime({
    visible,
    // A dialog that cannot render, in a hidden panel, owns no part of the stack's dim.
    enabled: layout.surface === "dialog" && panelActive,
    onFadedOut: handleFadedOut,
  });

  // The app-wide sheet stack unmounts a presentation once its sheet has left.
  const handleSheetDismissed = useCallback(() => {
    setMounted(false);
    if (layout.surface === "sheet") reportDismissal();
  }, [layout.surface, reportDismissal]);

  useLayoutEffect(() => {
    if (visible) dismissalPending.current = true;
    if (panelActive) return;

    // Complete dismissal when the inactive commit removes the portal, including when
    // a close animation was already running. Compact portal cleanup can also report dismissal.
    if (visible) onClose();
    finishDismissal();
  }, [panelActive, visible, onClose, finishDismissal]);

  // A web portal escapes its hidden panel. Unmount its presentation in the inactive commit
  // so a chat that freezes on the next commit cannot strand the overlay above another screen.
  return panelActive && (mounted || visible || dialog.present) ? (
    <AdaptiveModalSheetPresentation
      {...props}
      layout={layout}
      dialog={dialog}
      onSheetDismissed={handleSheetDismissed}
    />
  ) : null;
}

function isFixedDesktopHeight(desktopHeight: DimensionValue | undefined): boolean {
  return desktopHeight != null && desktopHeight !== "auto";
}

function ignoreClose() {}

/** A sheet that must stay open ignores every way of closing it, including its own close button. */
function resolveDismissal({
  dismissible = true,
  preventAutoDismiss = false,
  onClose,
  showCloseButton = true,
}: Pick<
  AdaptiveModalSheetProps,
  "dismissible" | "preventAutoDismiss" | "onClose" | "showCloseButton"
>) {
  const effectiveClose = dismissible ? onClose : ignoreClose;
  return {
    dismissible,
    onClose: effectiveClose,
    showCloseButton: showCloseButton && dismissible,
    autoDismissible: dismissible && !preventAutoDismiss,
    onBackdropPress: dismissible && preventAutoDismiss ? effectiveClose : undefined,
  };
}

function desktopLayerStyle(anchor: DesktopAnchor | undefined) {
  return anchor === "top" ? styles.desktopLayerTop : styles.desktopLayer;
}

function DesktopTopSpace({ anchor }: { anchor: DesktopAnchor | undefined }) {
  return anchor === "top" ? <View style={styles.desktopTopSpace} /> : null;
}

function AdaptiveModalSheetPresentation({
  header,
  showCloseButton: requestedShowCloseButton,
  visible,
  onClose: requestedClose,
  dismissible: requestedDismissible,
  preventAutoDismiss = false,
  layout,
  dialog,
  onSheetDismissed,
  children,
  footer,
  footerContainerStyle,
  stableFooterViewport,
  snapPoints,
  testID,
  desktopMaxWidth,
  desktopAnchor,
  desktopHeight,
  scrollable = true,
  bodyRef,
  presentation,
  contentStyle,
  bodyStyle,
  contextBridge = null,
  keyboard,
  initialFocus,
}: AdaptiveModalSheetProps & {
  layout: DialogPresentation;
  dialog: DialogLifetime;
  onSheetDismissed: () => void;
}) {
  const { t } = useTranslation();
  const { dismissible, onClose, showCloseButton, autoDismissible, onBackdropPress } =
    resolveDismissal({
      dismissible: requestedDismissible,
      preventAutoDismiss,
      onClose: requestedClose,
      showCloseButton: requestedShowCloseButton,
    });
  const resolvedSnapPoints = useMemo(() => snapPoints ?? ["65%", "90%"], [snapPoints]);
  const { surface, host, back } = layout;
  const hostsInStack = host === "stack";
  // The stack host registers itself; the portal does not.
  useDismissibleOverlay(visible && !hostsInStack, onClose);
  const footerView = useMemo(
    () => (footer ? <SheetFooter style={footerContainerStyle}>{footer}</SheetFooter> : null),
    [footer, footerContainerStyle],
  );
  useEffect(() => {
    if (!isWeb && visible) {
      // A newly opened sheet owns input. A keyboard belonging to the sheet below
      // would cover controls in the new sheet, which has no focused input yet.
      Keyboard.dismiss();
    }
  }, [visible]);

  const headerBack = header?.back?.onPress;
  const handleBack = useCallback(() => {
    // Back is consumed, so it cannot close what must stay open.
    if (!dismissible) return true;
    if (headerBack) {
      headerBack();
      return true;
    }
    if (back === "close" || preventAutoDismiss) {
      onClose();
      return true;
    }
    return false;
  }, [dismissible, headerBack, back, preventAutoDismiss, onClose]);
  // A dialog stays on screen while it fades out and while it holds the dim for one above it.
  const { sheetRef, handleSheetChange, handleSheetDismiss } = useIsolatedBottomSheetVisibility({
    visible: surface === "dialog" ? dialog.present : visible,
    isEnabled: hostsInStack,
    // A dialog held only for the dim leaves Back to the dialog above it.
    handlesBack: !dialog.inert,
    onClose,
    onBack: handleBack,
  });
  const modalLayer = useGlobalOverlayLayer("modal", dialog.present);
  const handleDismiss = useCallback(() => {
    handleSheetDismiss();
    onSheetDismissed();
  }, [handleSheetDismiss, onSheetDismissed]);

  const hasFixedDesktopHeight = isFixedDesktopHeight(desktopHeight);
  const desktopCardStyle = useMemo(
    () => [
      styles.desktopCard,
      hasFixedDesktopHeight && { height: desktopHeight },
      desktopMaxWidth != null && { maxWidth: desktopMaxWidth },
    ],
    [desktopMaxWidth, desktopHeight, hasFixedDesktopHeight],
  );
  const desktopOverlayStyle = useMemo(
    () => [styles.desktopOverlay, host === "portal" && { zIndex: modalLayer }],
    [host, modalLayer],
  );

  const handleOverlayKeyDown = useCallback(
    (event: KeyboardInputEvent) => {
      if (event.key !== "Escape") {
        if (!keyboard?.onKeyDown(event)) return false;
        event.preventDefault();
        return true;
      }
      event.preventDefault();
      event.stopPropagation();
      // A body that lists Escape among its keys undoes its own step first, such as a page that
      // returns to the one before it; Escape closes the sheet when the body has nothing to undo.
      if (keyboard?.keys.includes("Escape") && keyboard.onKeyDown(event)) return true;
      onClose();
      return true;
    },
    [keyboard, onClose],
  );
  const overlayKeys = useMemo(
    () => ["Escape", ...(keyboard?.keys ?? []).filter((key) => key !== "Escape")],
    [keyboard?.keys],
  );
  const overlayHandle = useOverlayRegistration({
    name: "paseo.dialog",
    keys: overlayKeys,
    active: visible,
    layer: modalLayer,
    onKeyDown: handleOverlayKeyDown,
    initialFocus,
  });
  const desktopScrollRef = useRef<RNScrollView>(null);
  const desktopReveal = useSheetReveal(
    surface === "dialog" ? bodyRef : undefined,
    desktopScrollRef,
  );
  const { scrollProps: desktopDragScrollProps, ScrollScope: DesktopScrollScope } =
    useDragScrollContainer({
      scrollRef: desktopScrollRef,
      axis: "vertical",
      disabled: surface !== "dialog" || !scrollable,
    });

  if (surface === "sheet") {
    return (
      <IsolatedBottomSheetModal
        ref={sheetRef}
        contextBridge={contextBridge}
        snapPoints={resolvedSnapPoints}
        index={0}
        enableDynamicSizing={false}
        onChange={handleSheetChange}
        onDismiss={handleDismiss}
        backdropOpacity={0.45}
        enablePanDownToClose={autoDismissible}
        backdropDismissible={autoDismissible}
        onBackdropPress={onBackdropPress}
        backgroundComponent={SheetBackground}
        handleComponent={SheetHandle}
        keyboardBehavior={getCompactSheetKeyboardBehavior(resolvedSnapPoints)}
        keyboardBlurBehavior="restore"
        accessible={false}
        presentation={presentation}
      >
        <OverlayLayerProvider layer={modalLayer}>
          <ActionScope activation={overlayHandle.actionScope}>
            <CompactSheetBody
              header={header}
              showCloseButton={showCloseButton}
              onClose={onClose}
              testID={testID}
              footer={footerView}
              scrollable={scrollable}
              bodyRef={bodyRef}
              bodyStyle={bodyStyle}
              contentStyle={contentStyle}
              stableFooterViewport={stableFooterViewport}
            >
              {children}
            </CompactSheetBody>
          </ActionScope>
        </OverlayLayerProvider>
      </IsolatedBottomSheetModal>
    );
  }

  const desktopStaticStyle = hasFixedDesktopHeight
    ? styles.compactStaticContent
    : styles.desktopStaticContent;
  const cardInner = (
    <OverlayLayerProvider layer={modalLayer}>
      {header ? (
        <SheetHeaderView header={header} onClose={onClose} showCloseButton={showCloseButton} />
      ) : null}
      <View
        ref={desktopReveal.viewportRef}
        collapsable={false}
        style={[scrollable ? styles.desktopScrollContainer : desktopStaticStyle, bodyStyle]}
      >
        {scrollable ? (
          <ScrollView
            ref={desktopScrollRef}
            {...desktopDragScrollProps}
            style={styles.desktopScroll}
            contentContainerStyle={SCROLL_CONTENT_GROW}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator
          >
            <DesktopScrollScope>
              <SheetContent
                ref={desktopReveal.contentRef}
                style={[styles.contentGrow, contentStyle]}
              >
                {children}
              </SheetContent>
            </DesktopScrollScope>
          </ScrollView>
        ) : (
          <SheetContent style={[desktopStaticStyle, contentStyle]}>{children}</SheetContent>
        )}
      </View>
      {footerView}
      {header || !dismissible ? null : (
        <IconButtonChromeProvider value="header-island">
          <View style={styles.floatingClose}>
            <ToolbarPill floating={false} testID="sheet-header-close-pill">
              <SheetHeaderIconButton
                icon="close"
                label={t("common.actions.close")}
                onPress={onClose}
              />
            </ToolbarPill>
          </View>
        </IconButtonChromeProvider>
      )}
    </OverlayLayerProvider>
  );

  const desktopContent = (
    <DialogFadeOverlay
      closing={!visible}
      inert={dialog.inert}
      dim={dialog.dim}
      backdropColor={DESKTOP_BACKDROP_COLOR}
      style={desktopOverlayStyle}
      layerStyle={desktopLayerStyle(desktopAnchor)}
      testID={testID}
    >
      <DismissBackdrop label={t("common.actions.dismiss")} onPress={onClose} />
      <DesktopTopSpace anchor={desktopAnchor} />
      <View ref={overlayHandle.ref} style={desktopCardStyle} role="dialog" aria-modal tabIndex={-1}>
        <ActionScope activation={overlayHandle.actionScope}>{cardInner}</ActionScope>
      </View>
    </DialogFadeOverlay>
  );

  // On web, use portal to overlay root for consistent stacking with toasts
  if (host === "portal") {
    if (!dialog.present) return null;
    return createPortal(desktopContent, getOverlayRoot());
  }

  return (
    // Both native presentations share Gorhom's app-wide stack. The dialog does not ride its
    // slide: the stack only hosts it, and the dialog fades itself. Independent RN Modals
    // present from their React ancestor's controller, so a root-owned sibling dialog
    // cannot present while that controller already has a dialog open on iOS.
    <IsolatedBottomSheetModal
      ref={sheetRef}
      contextBridge={contextBridge}
      snapPoints={NATIVE_DIALOG_SNAP_POINTS}
      index={0}
      enableDynamicSizing={false}
      onChange={handleSheetChange}
      onDismiss={handleDismiss}
      handleComponent={null}
      backgroundStyle={styles.nativeDialogBackground}
      enablePanDownToClose={false}
      enableHandlePanningGesture={false}
      enableContentPanningGesture={false}
      keyboardBehavior="extend"
      keyboardBlurBehavior="restore"
      accessible={false}
      presentation={presentation}
      motion="none"
    >
      <View style={styles.nativeDialogSurface}>{desktopContent}</View>
    </IsolatedBottomSheetModal>
  );
}
