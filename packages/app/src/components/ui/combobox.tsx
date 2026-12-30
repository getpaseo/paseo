import { ActionScope } from "@/actions";
import { hasSoftwareKeyboard, useOverlayRegistration, type KeyboardInputEvent } from "@/keyboard";
import { useSettledKeyboardHeight } from "@/keyboard/shift";
import { Modal } from "@/components/ui/modal";
import {
  createContext,
  createElement,
  Fragment,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import type { ReactElement, ReactNode } from "react";
import {
  View,
  Text,
  Pressable,
  ScrollView,
  Platform,
  StatusBar,
  useWindowDimensions,
  type LayoutChangeEvent,
  type PressableStateCallbackType,
  type StyleProp,
  type TextInputProps,
  type ViewStyle,
} from "react-native";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { EditingTextInput, type EditingTextInputHandle } from "@/components/ui/text-input";
import { StyleSheet, useUnistyles } from "react-native-unistyles";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { BottomSheetScrollView, type BottomSheetBackgroundProps } from "@gorhom/bottom-sheet";
import Animated, { FadeIn, FadeOut } from "react-native-reanimated";
import Check from "lucide-react-native/icons/check";
import File from "lucide-react-native/icons/file";
import Folder from "lucide-react-native/icons/folder";
import Search from "lucide-react-native/icons/search";
import {
  flip,
  offset as floatingOffset,
  shift,
  size as floatingSize,
  useFloating,
} from "@floating-ui/react-native";
import { getNextActiveIndex } from "./combobox-keyboard";
import {
  buildVisibleComboboxOptions,
  getComboboxFallbackIndex,
  orderVisibleComboboxOptions,
  shouldShowCustomComboboxOption,
} from "./combobox-options";
import type { ComboboxOptionModel } from "./combobox-options";
import { isWeb } from "@/constants/platform";
import { usesDesktopPopoverSpacing } from "@/constants/presentation";
import {
  IsolatedBottomSheetModal,
  SheetVisibleFrame,
  useIsolatedBottomSheetVisibility,
  useOverlayDismissal,
} from "./isolated-bottom-sheet-modal";
import {
  InlineHeaderView,
  SheetHeaderView,
  type SheetHeader,
  type SheetKeyboard,
} from "@/components/adaptive-modal-sheet";
import { FloatingSurface } from "@/components/ui/floating";
import { useDismissKeyboardOnOpen } from "@/components/ui/keyboard-dismiss";
import { useDismissibleOverlay } from "@/components/ui/overlay-dismissal";
import {
  registerActiveOptionNode,
  scrollActiveOptionIntoView,
} from "@/components/ui/scroll-active-option";
import { getOverlayRoot, OverlayLayerProvider, useOverlayLayer } from "@/lib/overlay-root";
import { density, densityIconBox } from "@/styles/density";
import { DensityIcon } from "@/components/ui/density-icon";
import { MenuSeparator } from "@/components/ui/menu/menu-item";
import {
  buildDesktopFrameStyle,
  resolveDesktopFloatingPlacement,
  resolveIsDesktopAboveSearch,
  shouldUseMeasuredTopStart,
} from "./combobox-frame-style";
import { usesDesktopComboboxPlacement } from "./combobox-placement-policy";

export { buildDesktopFrameStyle } from "./combobox-frame-style";

const IS_WEB = isWeb;
const TRAILING_ACTION_DATASET = { comboboxTrailingAction: true };
const FOOTER_DATASET = { comboboxFooter: true };
const FOCUSED_COMBOBOX_ACTION_SELECTOR =
  '[data-combobox-trailing-action] button, [data-combobox-trailing-action] [role="button"], [data-combobox-footer] button, [data-combobox-footer] [role="button"]';

export type ComboboxOption = ComboboxOptionModel;
export type ComboboxDesktopPlacement = "top-start" | "bottom-start" | "bottom-end";

export interface ComboboxProps {
  options: ComboboxOption[];
  value: string;
  onSelect: (id: string) => void;
  renderOption?: (input: {
    option: ComboboxOption;
    selected: boolean;
    active: boolean;
    onPress: () => void;
  }) => ReactElement;
  onSearchQueryChange?: (query: string) => void;
  searchable?: boolean;
  /** The caller answers the search query itself, so the options are shown as given. */
  remoteSearch?: boolean;
  /**
   * With `remoteSearch`, the options still answer an earlier query. No option is picked until
   * the user moves to one, so Enter cannot confirm a row the new query may not match.
   */
  remoteSearchPending?: boolean;
  placeholder?: string;
  searchPlaceholder?: string;
  emptyText?: string;
  allowCustomValue?: boolean;
  customValuePrefix?: string;
  customValueDescription?: string;
  customValueKind?: "directory" | "file";
  optionsPosition?: "below-search" | "above-search";
  title?: string;
  /**
   * Structured header. When provided, replaces `title` + `stickyHeader` and
   * is rendered via the shared SheetHeaderView (mobile) / InlineHeaderView
   * (desktop). Built-in search (when `searchable=true` and no `header.search`)
   * is folded into the header so its magnifying glass aligns with the title
   * and any leading icon at the sheet's shared indent.
   */
  header?: SheetHeader;
  mobileChildrenScrollEnabled?: boolean;
  /** Let custom desktop children own scrolling, for example a virtualized list. */
  desktopChildrenScrollEnabled?: boolean;
  /** Overrides the mobile scroll container spacing for custom child content. */
  mobileChildrenContentContainerStyle?: StyleProp<ViewStyle>;
  presentation?: "push" | "replace";
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Runs after the combobox finishes dismissing (sheet dismissal or desktop popover close). */
  onDismissed?: () => void;
  desktopPlacement?: ComboboxDesktopPlacement;
  /**
   * Prevents an initial frame at 0,0 by hiding desktop content until floating
   * coordinates resolve. This intentionally disables fade enter/exit animation
   * for that combobox instance to avoid animation overriding hidden opacity.
   */
  desktopPreventInitialFlash?: boolean;
  /** Minimum width for the desktop popover (overrides trigger-based width). */
  desktopMinWidth?: number;
  /** Keep the desktop popover at its opening width as its content changes. */
  desktopLockWidth?: boolean;
  /** Fixed height for the desktop popover (overrides default 400px max). */
  desktopFixedHeight?: number;
  /** Content rendered above the scroll area on desktop (sticky header). */
  stickyHeader?: ReactNode;
  /** Controls rendered between the search field and the options, such as list tabs. */
  toolbar?: ReactNode;
  /** Content rendered below the scroll area. */
  footer?: ReactNode;
  /** When true, selecting an option does not close the picker (multi-select mode). */
  keepOpenOnSelect?: boolean;
  anchorRef: React.RefObject<View | null>;
  /** Where focus goes when the picker closes. Defaults to whatever had focus when it opened. */
  restoreFocusRef?: React.RefObject<unknown>;
  /**
   * Keys custom `children` handle while the combobox is the top overlay. Return true from
   * `onKeyDown` to claim the key. Escape closes the combobox unless `onKeyDown` claims it.
   */
  keyboard?: SheetKeyboard;
  children?: ReactNode;
}

function resolveControlledOpen(
  open: boolean | undefined,
  internalOpen: boolean,
): { isControlled: boolean; isOpen: boolean } {
  const isControlled = typeof open === "boolean";
  return { isControlled, isOpen: isControlled ? open : internalOpen };
}

function toNumericStyleValue(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string") {
    const parsed = Number.parseFloat(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return null;
}

function ComboboxSheetBackground({ style }: BottomSheetBackgroundProps) {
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

export interface SearchInputProps {
  placeholder: string;
  onChangeText: (text: string) => void;
  onSubmitEditing?: () => void;
  autoFocus?: boolean;
  useBottomSheetInput?: boolean;
  resetKey?: string | number;
  role?: TextInputProps["role"];
  ariaControls?: string;
  ariaExpanded?: boolean;
  ariaActiveDescendant?: string;
}

export function SearchInput({
  placeholder,
  onChangeText,
  onSubmitEditing,
  autoFocus = false,
  useBottomSheetInput: _useBottomSheetInput = false,
  resetKey,
  role,
  ariaControls,
  ariaExpanded,
  ariaActiveDescendant,
}: SearchInputProps): ReactElement {
  const inputRef = useRef<EditingTextInputHandle>(null);
  const shouldAutoFocus = autoFocus && !hasSoftwareKeyboard;

  useEffect(() => {
    if (shouldAutoFocus && inputRef.current) {
      const timer = setTimeout(() => {
        inputRef.current?.focus();
      }, 50);
      return () => clearTimeout(timer);
    }
  }, [shouldAutoFocus]);

  return (
    <View style={styles.searchInputContainer}>
      <DensityIcon icon={Search} size="md" color="foregroundMuted" />
      <EditingTextInput
        ref={inputRef}
        style={styles.searchInput}
        placeholder={placeholder}
        resetKey={resetKey}
        role={role}
        aria-controls={ariaControls}
        aria-expanded={ariaExpanded}
        aria-activedescendant={ariaActiveDescendant}
        onChangeText={onChangeText}
        autoCapitalize="none"
        autoCorrect={false}
        autoFocus={shouldAutoFocus}
        onSubmitEditing={onSubmitEditing}
      />
    </View>
  );
}

interface ComboboxOptionRowContextValue {
  rowId: string;
  tabIndex: -1 | 0;
  selected: boolean;
}

const ComboboxOptionRowContext = createContext<ComboboxOptionRowContextValue | null>(null);

/**
 * Returns listbox-option ARIA and focus attributes for custom `Combobox` `renderOption` rows
 * rendered inside a desktop options listbox.
 */
export function useComboboxOptionRowAccessibilityProps(selected?: boolean) {
  const optionRow = useContext(ComboboxOptionRowContext);
  if (!optionRow) {
    return null;
  }
  return {
    nativeID: optionRow.rowId,
    tabIndex: optionRow.tabIndex,
    role: "option" as const,
    "aria-selected": selected ?? optionRow.selected,
  };
}

export interface ComboboxItemProps {
  label: string;
  /** Muted text before the label, such as a pull request number. */
  labelPrefix?: string;
  description?: string;
  descriptionLayout?: ComboboxOption["descriptionLayout"];
  kind?: "directory" | "file";
  leadingSlot?: ReactNode;
  trailingSlot?: ReactNode;
  /**
   * A button shown outside the row's own pressable. The button owns its spacing
   * and hit area.
   */
  trailingAction?: ReactNode;
  selected?: boolean;
  active?: boolean;
  disabled?: boolean;
  accessibilityLabel?: string;
  accessibilityDescribedBy?: string;
  accessibilityHint?: string;
  /** When true, bumps hover/pressed colors up one surface level (for items on elevated backgrounds). */
  elevated?: boolean;
  onPress: () => void;
  testID?: string;
}

/**
 * A button beside an option row's own pressable. Enter on it presses the button instead of choosing
 * the active option, and focusing it leaves the active option where it was.
 */
export function ComboboxTrailingAction({
  style,
  children,
}: {
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
}): ReactElement {
  return (
    <View style={style} dataSet={TRAILING_ACTION_DATASET}>
      {children}
    </View>
  );
}

export function ComboboxItem({
  label,
  labelPrefix,
  description,
  descriptionLayout,
  kind,
  leadingSlot,
  trailingSlot,
  trailingAction,
  selected,
  active,
  disabled,
  accessibilityLabel,
  accessibilityDescribedBy,
  accessibilityHint,
  elevated,
  onPress,
  testID,
}: ComboboxItemProps): ReactElement {
  const rowAccessibility = useComboboxOptionRowAccessibilityProps(selected);
  let leadingContent: ReactElement | null = null;
  if (leadingSlot) {
    leadingContent = <View style={styles.comboboxItemLeadingSlot}>{leadingSlot}</View>;
  } else if (kind === "directory") {
    leadingContent = (
      <View style={styles.comboboxItemLeadingSlot}>
        <DensityIcon icon={Folder} size="md" color="foregroundMuted" />
      </View>
    );
  } else if (kind === "file") {
    leadingContent = (
      <View style={styles.comboboxItemLeadingSlot}>
        <DensityIcon icon={File} size="md" color="foregroundMuted" />
      </View>
    );
  }

  const itemPressableStyle = useCallback(
    ({ pressed, hovered = false }: PressableStateCallbackType & { hovered?: boolean }) => [
      styles.comboboxItem,
      hovered && (elevated ? styles.comboboxItemHoveredElevated : styles.comboboxItemHovered),
      pressed && (elevated ? styles.comboboxItemPressedElevated : styles.comboboxItemPressed),
      active && styles.comboboxItemActive,
      disabled && styles.comboboxItemDisabled,
    ],
    [elevated, active, disabled],
  );

  const itemContentStyle = useMemo(
    () => [
      styles.comboboxItemContent,
      (labelPrefix || (description && descriptionLayout !== "stacked")) &&
        styles.comboboxItemContentInline,
    ],
    [description, descriptionLayout, labelPrefix],
  );
  const labelStyle = useMemo(
    () => [styles.comboboxItemLabel, labelPrefix && styles.comboboxItemLabelAfterPrefix],
    [labelPrefix],
  );

  const [hovered, setHovered] = useState(false);
  const handleHoverIn = useCallback(() => setHovered(true), []);
  const handleHoverOut = useCallback(() => setHovered(false), []);
  const splitPressableStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.comboboxItemSplitPressable,
      pressed && (elevated ? styles.comboboxItemPressedElevated : styles.comboboxItemPressed),
    ],
    [elevated],
  );
  const splitRowStyle = useMemo(
    () => [
      styles.comboboxItem,
      styles.comboboxItemSplitRow,
      hovered && (elevated ? styles.comboboxItemHoveredElevated : styles.comboboxItemHovered),
      active && styles.comboboxItemActive,
      disabled && styles.comboboxItemDisabled,
    ],
    [active, disabled, elevated, hovered],
  );

  const content = (
    <>
      {leadingContent}
      <View style={itemContentStyle}>
        {labelPrefix ? (
          <Text numberOfLines={1} style={styles.comboboxItemLabelPrefix}>
            {labelPrefix}
          </Text>
        ) : null}
        <Text numberOfLines={1} style={labelStyle}>
          {label}
        </Text>
        {description ? (
          <Text numberOfLines={1} style={styles.comboboxItemDescription}>
            {description}
          </Text>
        ) : null}
      </View>
      {selected || trailingSlot ? (
        <View style={styles.comboboxItemTrailingContainer}>
          <View style={styles.comboboxItemTrailingSlot}>
            {selected ? <DensityIcon icon={Check} size="md" color="foregroundMuted" /> : null}
          </View>
          {trailingSlot}
        </View>
      ) : null}
    </>
  );

  if (!trailingAction) {
    return (
      <Pressable
        {...rowAccessibility}
        testID={testID}
        disabled={disabled}
        onPress={onPress}
        style={itemPressableStyle}
        accessibilityRole={rowAccessibility ? undefined : "button"}
        accessibilityLabel={accessibilityLabel ?? label}
        aria-describedby={IS_WEB ? accessibilityDescribedBy : undefined}
        accessibilityHint={IS_WEB ? undefined : accessibilityHint}
      >
        {content}
      </Pressable>
    );
  }

  return (
    <View style={splitRowStyle} onPointerEnter={handleHoverIn} onPointerLeave={handleHoverOut}>
      <Pressable
        {...rowAccessibility}
        testID={testID}
        disabled={disabled}
        onPress={onPress}
        style={splitPressableStyle}
        accessibilityRole={rowAccessibility ? undefined : "button"}
        accessibilityLabel={accessibilityLabel ?? label}
        aria-describedby={IS_WEB ? accessibilityDescribedBy : undefined}
        accessibilityHint={IS_WEB ? undefined : accessibilityHint}
      >
        {content}
      </Pressable>
      <ComboboxTrailingAction style={styles.comboboxItemActionSlot}>
        {trailingAction}
      </ComboboxTrailingAction>
    </View>
  );
}

export function ComboboxEmpty({ children }: { children: ReactNode }): ReactElement {
  return (
    <Text testID="combobox-empty-text" style={styles.emptyText}>
      {children}
    </Text>
  );
}

type RenderOptionFn = NonNullable<ComboboxProps["renderOption"]>;

interface OptionRowProps {
  index: number;
  option: ComboboxOption;
  selected: boolean;
  active: boolean;
  onSelect: (id: string) => void;
  renderOption: RenderOptionFn | undefined;
  optionIdPrefix?: string;
  rowTabIndex?: -1 | 0;
}

function OptionRow({
  index,
  option,
  selected,
  active,
  onSelect,
  renderOption,
  optionIdPrefix,
  rowTabIndex,
}: OptionRowProps) {
  const handlePress = useCallback(() => onSelect(option.id), [onSelect, option.id]);
  const optionDataset = useMemo(() => ({ comboboxOptionIndex: String(index) }), [index]);
  const rowId = optionIdPrefix !== undefined ? `${optionIdPrefix}-option-${index}` : undefined;
  const rowRef = useCallback(
    (node: unknown) => {
      if (rowId !== undefined) {
        registerActiveOptionNode(rowId, node);
      }
    },
    [rowId],
  );
  const rowContext = useMemo<ComboboxOptionRowContextValue | null>(() => {
    if (rowId === undefined || rowTabIndex === undefined) {
      return null;
    }
    return { rowId, tabIndex: rowTabIndex, selected };
  }, [rowId, rowTabIndex, selected]);

  let item: ReactElement;
  if (renderOption) {
    item = renderOption({ option, selected, active, onPress: handlePress });
  } else {
    item = (
      <ComboboxItem
        label={option.label}
        description={option.description}
        descriptionLayout={option.descriptionLayout}
        kind={option.kind}
        selected={selected}
        active={active}
        onPress={handlePress}
      />
    );
  }

  if (rowContext) {
    return (
      <View ref={rowRef} dataSet={optionDataset}>
        <ComboboxOptionRowContext.Provider value={rowContext}>
          {item}
        </ComboboxOptionRowContext.Provider>
      </View>
    );
  }

  return (
    <View ref={rowRef} dataSet={optionDataset}>
      {item}
    </View>
  );
}

interface OptionsListProps {
  options: ComboboxOption[];
  value: string;
  activeIndex: number;
  emptyText: string;
  onSelect: (id: string) => void;
  renderOption: RenderOptionFn | undefined;
  optionIdPrefix?: string;
  rowTabIndex?: -1 | 0;
}

function OptionsList({
  options,
  value,
  activeIndex,
  emptyText,
  onSelect,
  renderOption,
  optionIdPrefix,
  rowTabIndex,
}: OptionsListProps): ReactElement {
  if (options.length === 0) {
    return <ComboboxEmpty>{emptyText}</ComboboxEmpty>;
  }
  return (
    <>
      {options.map((opt, index) => (
        <Fragment key={opt.id}>
          {/* Pinned options sit apart from the rest, in either list direction. */}
          {index > 0 && Boolean(options[index - 1]?.pinned) !== Boolean(opt.pinned) ? (
            <MenuSeparator testID="combobox-pinned-separator" />
          ) : null}
          <OptionRow
            index={index}
            option={opt}
            selected={opt.id === value}
            active={index === activeIndex}
            onSelect={onSelect}
            renderOption={renderOption}
            optionIdPrefix={optionIdPrefix}
            rowTabIndex={rowTabIndex}
          />
        </Fragment>
      ))}
    </>
  );
}

interface DesktopPositionInput {
  isDesktopAboveSearch: boolean;
  isMobile: boolean;
  desktopPlacement: ComboboxDesktopPlacement;
  referenceTop: number | null;
  referenceLeft: number | null;
  referenceAtOrigin: boolean;
  desktopContentWidth: number | null;
  windowWidth: number;
  windowHeight: number;
  collisionPadding: number;
  floatingTop: number | null;
  floatingLeft: number | null;
  floatingStyles: ReturnType<typeof useFloating>["floatingStyles"];
  desktopPreventInitialFlash: boolean;
  referenceWidth: number | null;
}

interface DesktopPositionResult {
  desktopPositionStyle:
    | { left: number; bottom: number }
    | ReturnType<typeof useFloating>["floatingStyles"];
  hasResolvedDesktopPosition: boolean;
  shouldHideDesktopContent: boolean;
  shouldUseDesktopFade: boolean;
  useMeasuredTopStartPosition: boolean;
}

function resolvePositionReady(
  input: DesktopPositionInput,
  useMeasured: boolean,
  measuredLeft: number | null,
  measuredBottom: number | null,
  aboveSearchBottom: number | null,
): boolean {
  const { isDesktopAboveSearch, floatingLeft, floatingTop, referenceAtOrigin } = input;
  const hasNonZeroFloating = (floatingTop ?? 0) !== 0 || floatingLeft !== 0;
  if (isDesktopAboveSearch) {
    return floatingLeft !== null && aboveSearchBottom !== null;
  }
  if (useMeasured) {
    return measuredLeft !== null && measuredBottom !== null;
  }
  return floatingLeft !== null && floatingTop !== null && (hasNonZeroFloating || referenceAtOrigin);
}

function computeDesktopPosition(input: DesktopPositionInput): DesktopPositionResult {
  const {
    isDesktopAboveSearch,
    referenceTop,
    referenceLeft,
    desktopContentWidth,
    windowWidth,
    windowHeight,
    collisionPadding,
    floatingLeft,
    floatingStyles,
    desktopPreventInitialFlash,
    referenceWidth,
  } = input;

  const desktopAboveSearchBottom =
    isDesktopAboveSearch && referenceTop !== null
      ? Math.max(windowHeight - referenceTop, collisionPadding)
      : null;
  const useMeasuredTopStartPosition = shouldUseMeasuredTopStart({
    ...input,
    usesDesktopComboboxPlacement,
  });
  const clampedMeasuredTopStartLeft =
    useMeasuredTopStartPosition && referenceLeft !== null && desktopContentWidth !== null
      ? Math.max(
          collisionPadding,
          Math.min(windowWidth - desktopContentWidth - collisionPadding, referenceLeft),
        )
      : null;
  const measuredTopStartBottom =
    useMeasuredTopStartPosition && referenceTop !== null
      ? Math.max(windowHeight - referenceTop + 5, collisionPadding)
      : null;

  const resolvedPositionReady = resolvePositionReady(
    input,
    useMeasuredTopStartPosition,
    clampedMeasuredTopStartLeft,
    measuredTopStartBottom,
    desktopAboveSearchBottom,
  );
  const hasResolvedDesktopPosition =
    referenceWidth !== null && referenceWidth > 0 && resolvedPositionReady;
  const shouldHideDesktopContent = desktopPreventInitialFlash && !hasResolvedDesktopPosition;
  const shouldUseDesktopFade = !desktopPreventInitialFlash;

  let desktopPositionStyle: DesktopPositionResult["desktopPositionStyle"];
  if (isDesktopAboveSearch) {
    desktopPositionStyle = {
      left: floatingLeft ?? 0,
      bottom: desktopAboveSearchBottom ?? 0,
    };
  } else if (useMeasuredTopStartPosition) {
    desktopPositionStyle = {
      left: clampedMeasuredTopStartLeft ?? 0,
      bottom: measuredTopStartBottom ?? 0,
    };
  } else {
    desktopPositionStyle = floatingStyles;
  }

  return {
    desktopPositionStyle,
    hasResolvedDesktopPosition,
    shouldHideDesktopContent,
    shouldUseDesktopFade,
    useMeasuredTopStartPosition,
  };
}

function advanceActiveIndex(itemCount: number, key: "ArrowDown" | "ArrowUp") {
  return (currentIndex: number) => getNextActiveIndex({ currentIndex, itemCount, key });
}

type DesktopKey = "ArrowDown" | "ArrowUp" | "Enter" | "Escape";

interface DesktopKeyHandlerInput {
  isOpen: boolean;
  orderedVisibleOptions: ComboboxOption[];
  activeIndex: number;
  remoteSearchPending: boolean;
  setActiveIndex: React.Dispatch<React.SetStateAction<number>>;
  handleSelect: (id: string) => void;
  handleClose: () => void;
}

function handleDesktopArrowKey(input: DesktopKeyHandlerInput, key: "ArrowDown" | "ArrowUp") {
  input.setActiveIndex(advanceActiveIndex(input.orderedVisibleOptions.length, key));
}

function handleDesktopEnterKey(input: DesktopKeyHandlerInput) {
  if (input.orderedVisibleOptions.length === 0) return;
  const { activeIndex, orderedVisibleOptions } = input;
  const picked = activeIndex >= 0 && activeIndex < orderedVisibleOptions.length;
  if (!picked && input.remoteSearchPending) return;
  const index = picked ? activeIndex : 0;
  input.handleSelect(orderedVisibleOptions[index].id);
}

interface FloatingSizeSetters {
  setAvailableSize: React.Dispatch<
    React.SetStateAction<{ width?: number; height?: number } | null>
  >;
  setReferenceWidth: React.Dispatch<React.SetStateAction<number | null>>;
}

function updateAvailableSize(
  setAvailableSize: FloatingSizeSetters["setAvailableSize"],
  availableWidth: number,
  availableHeight: number,
) {
  setAvailableSize((prev) => {
    const next = { width: availableWidth, height: availableHeight };
    if (!prev) return next;
    if (prev.width === next.width && prev.height === next.height) return prev;
    return next;
  });
}

function updateReferenceWidth(
  setReferenceWidth: FloatingSizeSetters["setReferenceWidth"],
  width: number,
) {
  setReferenceWidth((prev) => {
    if (!(width > 0)) return prev;
    if (prev === width) return prev;
    return width;
  });
}

interface MeasuredAnchorSetters {
  setReferenceLeft: React.Dispatch<React.SetStateAction<number | null>>;
  setReferenceTop: React.Dispatch<React.SetStateAction<number | null>>;
  setReferenceWidth: React.Dispatch<React.SetStateAction<number | null>>;
  setReferenceAtOrigin: React.Dispatch<React.SetStateAction<boolean>>;
}

function applyMeasuredAnchor(setters: MeasuredAnchorSetters, x: number, y: number, width: number) {
  setters.setReferenceLeft((prev) => (prev === x ? prev : x));
  setters.setReferenceAtOrigin(Math.abs(x) <= 1 && Math.abs(y) <= 1);
  setters.setReferenceTop((prev) => (prev === y ? prev : y));
  updateReferenceWidth(setters.setReferenceWidth, width);
}

function useActiveIndexSync(
  isOpen: boolean,
  isMobile: boolean,
  orderedVisibleOptions: ComboboxOption[],
  effectiveOptionsPosition: "below-search" | "above-search",
  normalizedSearch: string,
  value: string,
  remoteSearchPending: boolean,
  setActiveIndex: React.Dispatch<React.SetStateAction<number>>,
) {
  useEffect(() => {
    if (!isOpen) return;
    if (!IS_WEB && isMobile) return;
    setActiveIndex(
      remoteSearchPending
        ? -1
        : resolveInitialActiveIndex(
            orderedVisibleOptions,
            effectiveOptionsPosition,
            normalizedSearch,
            value,
          ),
    );
  }, [
    effectiveOptionsPosition,
    isMobile,
    isOpen,
    normalizedSearch,
    value,
    orderedVisibleOptions,
    remoteSearchPending,
    setActiveIndex,
  ]);
}

function useDesktopOptionsPinToBottom(
  isOpen: boolean,
  orderedVisibleOptions: ComboboxOption[],
  pinDesktopOptionsToBottom: () => void,
) {
  useEffect(() => {
    if (!isOpen) return;
    pinDesktopOptionsToBottom();
  }, [isOpen, orderedVisibleOptions, pinDesktopOptionsToBottom]);
}

function useDesktopFloatingUpdate(
  isOpen: boolean,
  isMobile: boolean,
  orderedVisibleOptionsLength: number,
  searchQuery: string,
  update: () => unknown,
) {
  useLayoutEffect(() => {
    if (!isOpen || isMobile) return;
    void update();
  }, [isOpen, isMobile, orderedVisibleOptionsLength, searchQuery, update]);
}

function useResetSearchOnOpen(
  isOpen: boolean,
  setSearchQueryWithCallback: (query: string) => void,
  bumpSearchResetKey: () => void,
) {
  useEffect(() => {
    if (isOpen) {
      setSearchQueryWithCallback("");
      bumpSearchResetKey();
    }
  }, [isOpen, setSearchQueryWithCallback, bumpSearchResetKey]);
}

interface DesktopResetSetters {
  setAvailableSize: React.Dispatch<
    React.SetStateAction<{ width?: number; height?: number } | null>
  >;
  setDesktopContentWidth: React.Dispatch<React.SetStateAction<number | null>>;
  setReferenceLeft: React.Dispatch<React.SetStateAction<number | null>>;
  setReferenceWidth: React.Dispatch<React.SetStateAction<number | null>>;
}

function useDesktopPositionReset(
  isOpen: boolean,
  isMobile: boolean,
  desktopPlacement: ComboboxDesktopPlacement,
  update: () => unknown,
  setters: DesktopResetSetters,
) {
  const { setAvailableSize, setDesktopContentWidth, setReferenceLeft, setReferenceWidth } = setters;
  useEffect(() => {
    if (!isOpen || isMobile) {
      setAvailableSize(null);
      setDesktopContentWidth(null);
      setReferenceLeft(null);
      setReferenceWidth(null);
      return;
    }
    const raf = requestAnimationFrame(() => void update());
    return () => cancelAnimationFrame(raf);
  }, [
    desktopPlacement,
    isMobile,
    isOpen,
    update,
    setAvailableSize,
    setDesktopContentWidth,
    setReferenceLeft,
    setReferenceWidth,
  ]);
}

function useAnchorMeasure(
  isOpen: boolean,
  isMobile: boolean,
  anchorRef: React.RefObject<View | null>,
  searchQuery: string,
  windowHeight: number,
  setters: MeasuredAnchorSetters,
) {
  const { setReferenceLeft, setReferenceTop, setReferenceWidth, setReferenceAtOrigin } = setters;
  useEffect(() => {
    if (!isOpen || isMobile) {
      setReferenceLeft(null);
      setReferenceAtOrigin(false);
      setReferenceTop(null);
      return;
    }

    const referenceEl = anchorRef.current;
    if (!referenceEl) {
      setReferenceAtOrigin(false);
      setReferenceTop(null);
      return;
    }

    const measure = () => {
      referenceEl.measureInWindow((x, y, width) => {
        applyMeasuredAnchor(
          { setReferenceLeft, setReferenceTop, setReferenceWidth, setReferenceAtOrigin },
          x,
          y,
          width,
        );
      });
    };

    measure();
    const raf = requestAnimationFrame(measure);
    return () => cancelAnimationFrame(raf);
  }, [
    anchorRef,
    isMobile,
    isOpen,
    searchQuery,
    windowHeight,
    setReferenceLeft,
    setReferenceTop,
    setReferenceWidth,
    setReferenceAtOrigin,
  ]);
}

function applySetOpen(
  isControlled: boolean,
  setInternalOpen: React.Dispatch<React.SetStateAction<boolean>>,
  onOpenChange: ((open: boolean) => void) | undefined,
  nextOpen: boolean,
) {
  if (!isControlled) {
    setInternalOpen(nextOpen);
  }
  onOpenChange?.(nextOpen);
}

function applySetSearchQuery(
  setSearchQuery: React.Dispatch<React.SetStateAction<string>>,
  onSearchQueryChange: ((query: string) => void) | undefined,
  nextQuery: string,
) {
  setSearchQuery(nextQuery);
  onSearchQueryChange?.(nextQuery);
}

function applyDesktopContentLayout(
  event: LayoutChangeEvent,
  setDesktopContentWidth: React.Dispatch<React.SetStateAction<number | null>>,
  useMeasuredTopStartPosition: boolean,
  hasResolvedDesktopPosition: boolean,
  update: () => unknown,
) {
  const { width } = event.nativeEvent.layout;
  setDesktopContentWidth((prev) => (prev === width ? prev : width));
  if (!useMeasuredTopStartPosition || !hasResolvedDesktopPosition) {
    void update();
  }
}

function runIfSelected(keepOpenOnSelect: boolean, handleClose: () => void) {
  if (!keepOpenOnSelect) {
    handleClose();
  }
}

function runIfPinOpen(isOpen: boolean, pin: () => void) {
  if (!isOpen) return;
  pin();
}

function runIfSubmitSearch(
  showCustomOption: boolean,
  handleSelect: (id: string) => void,
  sanitizedSearchValue: string,
) {
  if (showCustomOption) {
    handleSelect(sanitizedSearchValue);
  }
}

function computeCollisionPadding(): number {
  const basePadding = 16;
  if (Platform.OS !== "android") return basePadding;
  const statusBarHeight = StatusBar.currentHeight ?? 0;
  return Math.max(basePadding, statusBarHeight + basePadding);
}

function scrollDesktopOptionsToEnd(scrollRef: React.RefObject<ScrollView | null>) {
  scrollRef.current?.scrollToEnd({ animated: false });
  requestAnimationFrame(() => {
    scrollRef.current?.scrollToEnd({ animated: false });
  });
}

function resolveEffectiveOptionsPosition(
  isMobile: boolean,
  optionsPosition: "below-search" | "above-search",
): "below-search" | "above-search" {
  return isMobile ? "below-search" : optionsPosition;
}

function maybePinDesktopOptionsToBottom(
  isMobile: boolean,
  effectiveOptionsPosition: "below-search" | "above-search",
  scrollRef: React.RefObject<ScrollView | null>,
) {
  if (isMobile || effectiveOptionsPosition !== "above-search") return;
  scrollDesktopOptionsToEnd(scrollRef);
}

interface FloatingMiddlewareInput {
  collisionPadding: number;
  keyboardHeight: number;
  isDesktopAboveSearch: boolean;
  setAvailableSize: FloatingSizeSetters["setAvailableSize"];
  setReferenceWidth: FloatingSizeSetters["setReferenceWidth"];
}

function buildFloatingMiddleware(input: FloatingMiddlewareInput) {
  const {
    collisionPadding,
    keyboardHeight,
    isDesktopAboveSearch,
    setAvailableSize,
    setReferenceWidth,
  } = input;
  // The native popover's boundary is the window, which the software keyboard covers. The keyboard
  // height changes once the keyboard settles, so this also re-measures an anchor that rides it.
  const padding = {
    top: collisionPadding,
    left: collisionPadding,
    right: collisionPadding,
    bottom: collisionPadding + keyboardHeight,
  };
  return [
    floatingOffset(usesDesktopComboboxPlacement ? 5 : 4),
    ...(usesDesktopComboboxPlacement ? [] : [flip({ padding })]),
    ...(isDesktopAboveSearch ? [] : [shift({ padding })]),
    floatingSize({
      padding,
      apply({ availableWidth, availableHeight, rects }) {
        updateAvailableSize(setAvailableSize, availableWidth, availableHeight);
        updateReferenceWidth(setReferenceWidth, rects.reference.width);
      },
    }),
  ];
}

function isDesktopKey(key: string): key is DesktopKey {
  return key === "ArrowDown" || key === "ArrowUp" || key === "Enter" || key === "Escape";
}

function dispatchDesktopKey(
  input: DesktopKeyHandlerInput,
  key: DesktopKey,
  event?: KeyboardInputEvent,
): boolean {
  if (!input.isOpen) return false;
  // A native mobile bail used to live here because native had no key source, so
  // nothing could call this. It has one now, and the sheet highlights an active
  // row like the popover does, so a hardware keyboard drives both.
  if (key === "ArrowDown" || key === "ArrowUp") {
    event?.preventDefault();
    handleDesktopArrowKey(input, key);
    return true;
  }
  if (key === "Enter") {
    // Consume the shortcut but keep the browser's default button activation when the user moved
    // keyboard focus onto a trailing action or footer button inside the combobox.
    if (isWeb && document.activeElement?.matches(FOCUSED_COMBOBOX_ACTION_SELECTOR)) {
      return true;
    }
    if (input.orderedVisibleOptions.length === 0) return false;
    event?.preventDefault();
    handleDesktopEnterKey(input);
    return true;
  }
  if (key === "Escape") {
    event?.preventDefault();
    input.handleClose();
    return true;
  }
  return false;
}

function resolveInitialActiveIndex(
  orderedVisibleOptions: ComboboxOption[],
  effectiveOptionsPosition: "below-search" | "above-search",
  normalizedSearch: string,
  value: string,
): number {
  if (orderedVisibleOptions.length === 0) return -1;
  const fallbackIndex = getComboboxFallbackIndex(
    orderedVisibleOptions.length,
    effectiveOptionsPosition,
  );
  if (normalizedSearch) return fallbackIndex;
  const selectedIndex = orderedVisibleOptions.findIndex((opt) => opt.id === value);
  return selectedIndex >= 0 ? selectedIndex : fallbackIndex;
}

interface MobileBodyProps {
  overlayLayer: number;
  isOpen: boolean;
  snapPoints: string[];
  handleIndicatorStyle: { backgroundColor: string };
  titleColor: string;
  title: string;
  header: SheetHeader | undefined;
  onClose: () => void;
  stickyHeader: ReactNode;
  toolbar: ReactNode;
  footer: ReactNode;
  searchable: boolean;
  hasChildren: boolean;
  mobileChildrenScrollEnabled: boolean;
  mobileChildrenContentContainerStyle: StyleProp<ViewStyle>;
  presentation?: "push" | "replace";
  searchResetKey: number;
  searchPlaceholder: string;
  searchQuery: string;
  setSearchQueryWithCallback: (query: string) => void;
  handleSubmitSearch: () => void;
  orderedVisibleOptions: ComboboxOption[];
  value: string;
  activeIndex: number;
  emptyText: string;
  handleSelect: (id: string) => void;
  renderOption: RenderOptionFn | undefined;
  children: ReactNode;
}

function MobileComboboxBody(
  props: MobileBodyProps & { mounted: boolean; onDismissed: () => void },
): ReactElement | null {
  return props.mounted ? <MobileComboboxSheet {...props} /> : null;
}

function MobileComboboxSheet(props: MobileBodyProps & { onDismissed: () => void }): ReactElement {
  const {
    sheetRef: bottomSheetRef,
    handleSheetChange,
    handleSheetDismiss,
  } = useIsolatedBottomSheetVisibility({
    visible: props.isOpen,
    onClose: props.onClose,
    onDismissed: props.onDismissed,
  });
  const comboboxTitleStyle = useMemo(
    () => [styles.comboboxTitle, { color: props.titleColor }],
    [props.titleColor],
  );
  const body = props.hasChildren ? (
    props.children
  ) : (
    <OptionsList
      options={props.orderedVisibleOptions}
      value={props.value}
      activeIndex={props.activeIndex}
      emptyText={props.emptyText}
      onSelect={props.handleSelect}
      renderOption={props.renderOption}
    />
  );

  return (
    <IsolatedBottomSheetModal
      ref={bottomSheetRef}
      contextBridge={null}
      snapPoints={props.snapPoints}
      index={0}
      enableDynamicSizing={false}
      onChange={handleSheetChange}
      onDismiss={handleSheetDismiss}
      backdropOpacity={0.45}
      enablePanDownToClose
      backgroundComponent={ComboboxSheetBackground}
      handleIndicatorStyle={props.handleIndicatorStyle}
      keyboardBehavior="extend"
      keyboardBlurBehavior="none"
      presentation={props.presentation}
    >
      <OverlayLayerProvider layer={props.overlayLayer}>
        <ComboboxSheetFrame footer={props.footer}>
          {props.header ? (
            <SheetHeaderView header={props.header} onClose={props.onClose} />
          ) : (
            <>
              <View style={styles.bottomSheetHeader}>
                <Text key={props.titleColor} style={comboboxTitleStyle}>
                  {props.title}
                </Text>
              </View>
              {props.stickyHeader}
              {!props.hasChildren && props.searchable ? (
                <SearchInput
                  placeholder={props.searchPlaceholder}
                  onChangeText={props.setSearchQueryWithCallback}
                  onSubmitEditing={props.handleSubmitSearch}
                  autoFocus={false}
                  useBottomSheetInput
                  resetKey={props.searchResetKey}
                />
              ) : null}
              {props.toolbar ? <View style={styles.toolbar}>{props.toolbar}</View> : null}
            </>
          )}
          {props.hasChildren && !props.mobileChildrenScrollEnabled ? (
            body
          ) : (
            <BottomSheetScrollView
              style={styles.mobileSheetBody}
              contentContainerStyle={[
                styles.comboboxScrollContent,
                props.mobileChildrenContentContainerStyle,
              ]}
              keyboardShouldPersistTaps="handled"
              showsVerticalScrollIndicator={false}
            >
              {body}
            </BottomSheetScrollView>
          )}
        </ComboboxSheetFrame>
      </OverlayLayerProvider>
    </IsolatedBottomSheetModal>
  );
}

/**
 * Rendered on the far side of the sheet's portal so `SheetVisibleFrame` clears the screen's
 * bottom inset in lockstep with the keyboard, not the inset left where the combobox was opened.
 */
function ComboboxSheetFrame({ footer, children }: { footer?: ReactNode; children: ReactNode }) {
  const footerView = useMemo(
    () =>
      footer ? (
        <View style={styles.footer} dataSet={FOOTER_DATASET}>
          {footer}
        </View>
      ) : undefined,
    [footer],
  );
  return (
    <SheetVisibleFrame footer={footerView} safeAreaInset="frame">
      <View style={styles.mobileSheetFrame}>{children}</View>
    </SheetVisibleFrame>
  );
}

interface DesktopBodyProps {
  overlayLayer: number;
  isOpen: boolean;
  handleClose: () => void;
  setOverlayScope: (node: unknown) => void;
  handleDesktopKey: (key: DesktopKey, event?: KeyboardInputEvent) => boolean;
  refs: ReturnType<typeof useFloating>["refs"];
  shouldUseDesktopFade: boolean;
  desktopFrameStyle: StyleProp<ViewStyle>;
  handleDesktopContentLayout: (event: LayoutChangeEvent) => void;
  header: SheetHeader | undefined;
  stickyHeader: ReactNode;
  toolbar: ReactNode;
  footer: ReactNode;
  searchable: boolean;
  searchPlaceholder: string;
  searchQuery: string;
  setSearchQueryWithCallback: (query: string) => void;
  handleSubmitSearch: () => void;
  effectiveOptionsPosition: "below-search" | "above-search";
  desktopOptionsScrollRef: React.RefObject<ScrollView | null>;
  desktopAboveSearchContentContainerStyle: unknown;
  handleDesktopOptionsContentSizeChange: () => void;
  orderedVisibleOptions: ComboboxOption[];
  value: string;
  activeIndex: number;
  emptyText: string;
  handleSelect: (id: string) => void;
  renderOption: RenderOptionFn | undefined;
  hasChildren: boolean;
  childrenScrollEnabled: boolean;
  children: ReactNode;
}

function DesktopComboboxChildrenBody(props: {
  header: SheetHeader | undefined;
  stickyHeader: ReactNode;
  scrollEnabled: boolean;
  children: ReactNode;
}): ReactElement {
  const header = props.header ? <InlineHeaderView header={props.header} /> : props.stickyHeader;
  if (!props.scrollEnabled) {
    return (
      <>
        {header}
        <View style={styles.desktopChildrenBody}>{props.children}</View>
      </>
    );
  }
  return (
    <>
      {header}
      <ScrollView
        contentContainerStyle={styles.desktopChildrenScrollContent}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        style={styles.desktopScroll}
      >
        {props.children}
      </ScrollView>
    </>
  );
}

function DesktopComboboxOptionsBody(props: {
  header: SheetHeader | undefined;
  stickyHeader: ReactNode;
  toolbar: ReactNode;
  searchable: boolean;
  searchPlaceholder: string;
  searchQuery: string;
  setSearchQueryWithCallback: (query: string) => void;
  handleSubmitSearch: () => void;
  effectiveOptionsPosition: "below-search" | "above-search";
  desktopOptionsScrollRef: React.RefObject<ScrollView | null>;
  desktopAboveSearchContentContainerStyle: unknown;
  handleDesktopOptionsContentSizeChange: () => void;
  orderedVisibleOptions: ComboboxOption[];
  value: string;
  activeIndex: number;
  emptyText: string;
  handleSelect: (id: string) => void;
  renderOption: RenderOptionFn | undefined;
  optionIdPrefix: string;
  listboxId: string;
  hasBuiltInSearch: boolean;
  hasHeaderSearch: boolean;
  isSearchOwned: boolean;
  activeOptionId: string | undefined;
}): ReactElement {
  const list = (
    <OptionsList
      options={props.orderedVisibleOptions}
      value={props.value}
      activeIndex={props.activeIndex}
      emptyText={props.emptyText}
      onSelect={props.handleSelect}
      renderOption={props.renderOption}
      optionIdPrefix={props.optionIdPrefix}
      rowTabIndex={IS_WEB ? -1 : undefined}
    />
  );
  let renderedList: ReactNode = list;
  if (IS_WEB && props.isSearchOwned) {
    renderedList = createElement(
      "div",
      {
        id: props.listboxId,
        role: "listbox",
        "aria-label": props.header?.title ?? props.searchPlaceholder,
      },
      list,
    );
  }
  const resolvedHeader = useMemo(() => {
    if (!props.header) return undefined;
    if (!IS_WEB || !props.hasHeaderSearch || !props.header.search) {
      return props.header;
    }
    return {
      ...props.header,
      search: {
        ...props.header.search,
        role: "combobox" as const,
        ariaExpanded: true,
        ariaControls: props.listboxId,
        ariaActiveDescendant: props.activeOptionId,
      },
    };
  }, [props.activeOptionId, props.hasHeaderSearch, props.header, props.listboxId]);

  useEffect(() => {
    scrollActiveOptionIntoView(props.desktopOptionsScrollRef, props.activeOptionId);
  }, [props.activeOptionId, props.desktopOptionsScrollRef]);

  return (
    <>
      {resolvedHeader ? <InlineHeaderView header={resolvedHeader} /> : props.stickyHeader}
      {props.hasBuiltInSearch ? (
        <SearchInput
          placeholder={props.searchPlaceholder}
          onChangeText={props.setSearchQueryWithCallback}
          onSubmitEditing={props.handleSubmitSearch}
          autoFocus
          useBottomSheetInput={false}
          role={IS_WEB ? "combobox" : undefined}
          ariaExpanded={IS_WEB ? true : undefined}
          ariaControls={IS_WEB ? props.listboxId : undefined}
          ariaActiveDescendant={props.activeOptionId}
        />
      ) : null}
      {props.toolbar ? <View style={styles.toolbar}>{props.toolbar}</View> : null}
      {props.effectiveOptionsPosition === "above-search" ? (
        <ScrollView
          ref={props.desktopOptionsScrollRef}
          contentContainerStyle={props.desktopAboveSearchContentContainerStyle as never}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
          style={styles.desktopScroll}
          onContentSizeChange={props.handleDesktopOptionsContentSizeChange}
        >
          {renderedList}
        </ScrollView>
      ) : (
        <ScrollView
          ref={props.desktopOptionsScrollRef}
          contentContainerStyle={styles.desktopScrollContent}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
          style={styles.desktopScroll}
        >
          {renderedList}
        </ScrollView>
      )}
    </>
  );
}

function resolveDesktopComboboxAria(
  input: {
    hasChildren: boolean;
    searchable: boolean;
    header: SheetHeader | undefined;
    activeIndex: number;
    optionCount: number;
  },
  optionIdPrefix: string,
) {
  const listboxId = `${optionIdPrefix}-listbox`;
  const hasBuiltInSearch = !input.hasChildren && input.searchable && !input.header;
  const hasHeaderSearch = !input.hasChildren && Boolean(input.header?.search);
  const isSearchOwned = hasBuiltInSearch || hasHeaderSearch;
  const containerIsListbox = !input.hasChildren && !isSearchOwned;
  const hasValidOption =
    !input.hasChildren && input.activeIndex >= 0 && input.activeIndex < input.optionCount;
  const activeOptionId = hasValidOption
    ? `${optionIdPrefix}-option-${input.activeIndex}`
    : undefined;
  return {
    listboxId,
    hasBuiltInSearch,
    hasHeaderSearch,
    isSearchOwned,
    containerIsListbox,
    activeOptionId,
    containerActiveDescendant: containerIsListbox ? activeOptionId : undefined,
  };
}

function DesktopComboboxBody(props: DesktopBodyProps): ReactElement | null {
  const active = useRetainedPanelActive();
  const optionIdPrefix = useId();
  const {
    listboxId,
    hasBuiltInSearch,
    hasHeaderSearch,
    isSearchOwned,
    containerIsListbox,
    activeOptionId,
    containerActiveDescendant,
  } = resolveDesktopComboboxAria(
    {
      hasChildren: props.hasChildren,
      searchable: props.searchable,
      header: props.header,
      activeIndex: props.activeIndex,
      optionCount: props.orderedVisibleOptions.length,
    },
    optionIdPrefix,
  );
  const setOverlayScope = props.setOverlayScope;
  // Floating UI allocates a fresh `refs` object per render; keep the callback ref stable so
  // React does not detach and re-register the overlay focus scope on every state update.
  const setFloatingFnRef = useRef(props.refs.setFloating);
  setFloatingFnRef.current = props.refs.setFloating;
  const containerIsListboxRef = useRef(containerIsListbox);
  containerIsListboxRef.current = containerIsListbox;
  const setFloatingRef = useCallback(
    (node: View | null) => {
      if (IS_WEB && typeof HTMLElement !== "undefined" && node instanceof HTMLElement) {
        node.setAttribute("role", containerIsListboxRef.current ? "listbox" : "dialog");
      }
      setFloatingFnRef.current(node);
      setOverlayScope(node);
    },
    [setOverlayScope],
  );

  // Remove the portal before a retained chat can freeze its closing update.
  if (!active) return null;

  const overlay = (
    <OverlayLayerProvider layer={props.overlayLayer}>
      <View
        ref={props.refs.setOffsetParent}
        collapsable={false}
        style={[
          styles.desktopOverlay,
          isWeb ? styles.desktopOverlayWeb : null,
          isWeb ? { zIndex: props.overlayLayer } : null,
        ]}
      >
        <Pressable style={styles.desktopBackdrop} onPress={props.handleClose} />
        <FloatingSurface
          testID="combobox-desktop-container"
          entering={props.shouldUseDesktopFade ? FadeIn.duration(100) : undefined}
          exiting={props.shouldUseDesktopFade ? FadeOut.duration(100) : undefined}
          style={styles.desktopContainer}
          frameStyle={props.desktopFrameStyle}
          ref={setFloatingRef}
          collapsable={false}
          role={containerIsListbox ? undefined : "dialog"}
          aria-modal={containerIsListbox ? undefined : true}
          aria-activedescendant={containerActiveDescendant}
          tabIndex={-1}
          onLayout={props.handleDesktopContentLayout}
        >
          {props.hasChildren ? (
            <DesktopComboboxChildrenBody
              header={props.header}
              stickyHeader={props.stickyHeader}
              scrollEnabled={props.childrenScrollEnabled}
            >
              {props.children}
            </DesktopComboboxChildrenBody>
          ) : (
            <DesktopComboboxOptionsBody
              header={props.header}
              stickyHeader={props.stickyHeader}
              toolbar={props.toolbar}
              searchable={props.searchable}
              searchPlaceholder={props.searchPlaceholder}
              searchQuery={props.searchQuery}
              setSearchQueryWithCallback={props.setSearchQueryWithCallback}
              handleSubmitSearch={props.handleSubmitSearch}
              effectiveOptionsPosition={props.effectiveOptionsPosition}
              desktopOptionsScrollRef={props.desktopOptionsScrollRef}
              desktopAboveSearchContentContainerStyle={
                props.desktopAboveSearchContentContainerStyle
              }
              handleDesktopOptionsContentSizeChange={props.handleDesktopOptionsContentSizeChange}
              orderedVisibleOptions={props.orderedVisibleOptions}
              value={props.value}
              activeIndex={props.activeIndex}
              emptyText={props.emptyText}
              handleSelect={props.handleSelect}
              renderOption={props.renderOption}
              optionIdPrefix={optionIdPrefix}
              listboxId={listboxId}
              hasBuiltInSearch={hasBuiltInSearch}
              hasHeaderSearch={hasHeaderSearch}
              isSearchOwned={isSearchOwned}
              activeOptionId={activeOptionId}
            />
          )}
          {props.footer ? (
            <View style={styles.footer} dataSet={FOOTER_DATASET}>
              {props.footer}
            </View>
          ) : null}
        </FloatingSurface>
      </View>
    </OverlayLayerProvider>
  );

  if (isWeb && typeof document !== "undefined") {
    return createPortal(overlay, getOverlayRoot());
  }

  return (
    <Modal
      transparent
      animationType="none"
      visible={props.isOpen}
      onRequestClose={props.handleClose}
    >
      {overlay}
    </Modal>
  );
}

function filtersLocally(input: { searchable: boolean; remoteSearch?: boolean }): boolean {
  return input.searchable && !input.remoteSearch;
}

export function Combobox({
  options,
  value,
  onSelect,
  renderOption,
  onSearchQueryChange,
  searchable = true,
  remoteSearch,
  remoteSearchPending,
  placeholder,
  searchPlaceholder,
  emptyText,
  allowCustomValue = false,
  customValuePrefix = "Use",
  customValueDescription,
  customValueKind,
  optionsPosition = "below-search",
  title,
  header,
  mobileChildrenScrollEnabled = true,
  desktopChildrenScrollEnabled = true,
  mobileChildrenContentContainerStyle,
  presentation,
  open,
  onOpenChange,
  onDismissed,
  desktopPlacement = "bottom-start",
  desktopPreventInitialFlash = true,
  desktopMinWidth,
  desktopLockWidth,
  desktopFixedHeight,
  stickyHeader,
  toolbar,
  footer,
  keepOpenOnSelect = false,
  anchorRef,
  restoreFocusRef,
  keyboard,
  children,
}: ComboboxProps): ReactElement | null {
  const { t } = useTranslation();
  const { theme } = useUnistyles();
  const resolvedPlaceholder = placeholder ?? t("common.placeholders.search");
  const resolvedEmptyText = emptyText ?? t("common.empty.noOptionsMatchSearch");
  const resolvedTitle = title ?? t("common.actions.select");
  const isMobile = useIsCompactFormFactor();
  const active = useRetainedPanelActive();
  const floatingLayer = useOverlayLayer("floating");
  const titleColor = theme.colors.foreground;
  const effectiveOptionsPosition = resolveEffectiveOptionsPosition(isMobile, optionsPosition);
  const isDesktopAboveSearch = resolveIsDesktopAboveSearch({
    isMobile,
    usesDesktopComboboxPlacement,
    effectiveOptionsPosition,
  });
  const { height: windowHeight, width: windowWidth } = useWindowDimensions();
  const snapPoints = useMemo(() => ["60%", "90%"], []);
  const [availableSize, setAvailableSize] = useState<{ width?: number; height?: number } | null>(
    null,
  );
  const [referenceWidth, setReferenceWidth] = useState<number | null>(null);
  const [referenceLeft, setReferenceLeft] = useState<number | null>(null);
  const [referenceTop, setReferenceTop] = useState<number | null>(null);
  const [referenceAtOrigin, setReferenceAtOrigin] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResetKey, bumpSearchResetKey] = useReducer((key: number) => key + 1, 0);
  const [activeIndex, setActiveIndex] = useState<number>(-1);
  const desktopOptionsScrollRef = useRef<ScrollView>(null);
  const [desktopContentWidth, setDesktopContentWidth] = useState<number | null>(null);

  const [internalOpen, setInternalOpen] = useState(false);
  const { isControlled, isOpen } = resolveControlledOpen(open, internalOpen);

  const setOpen = useCallback(
    (nextOpen: boolean) => applySetOpen(isControlled, setInternalOpen, onOpenChange, nextOpen),
    [isControlled, onOpenChange],
  );

  const setSearchQueryWithCallback = useCallback(
    (nextQuery: string) => applySetSearchQuery(setSearchQuery, onSearchQueryChange, nextQuery),
    [onSearchQueryChange],
  );

  const handleClose = useCallback(() => {
    setOpen(false);
    setSearchQueryWithCallback("");
    bumpSearchResetKey();
  }, [setOpen, setSearchQueryWithCallback]);

  useEffect(() => {
    if (!active && isOpen) handleClose();
  }, [active, isOpen, handleClose]);
  const { sheetMounted, handleSheetDismissed } = useOverlayDismissal({
    open: isOpen,
    active,
    isSheet: isMobile,
    onDismissed,
  });
  useDismissibleOverlay(isOpen, handleClose);

  useResetSearchOnOpen(isOpen, setSearchQueryWithCallback, bumpSearchResetKey);

  const collisionPadding = useMemo(computeCollisionPadding, []);
  const keyboardHeight = useSettledKeyboardHeight();

  const middleware = useMemo(
    () =>
      buildFloatingMiddleware({
        collisionPadding,
        keyboardHeight,
        isDesktopAboveSearch,
        setAvailableSize,
        setReferenceWidth,
      }),
    [collisionPadding, isDesktopAboveSearch, keyboardHeight],
  );

  const { refs, floatingStyles, update } = useFloating({
    placement: resolveDesktopFloatingPlacement({ usesDesktopComboboxPlacement, desktopPlacement }),
    middleware,
    sameScrollView: false,
    elements: {
      reference: anchorRef.current ?? undefined,
    },
  });

  useDesktopPositionReset(isOpen, isMobile, desktopPlacement, update, {
    setAvailableSize,
    setDesktopContentWidth,
    setReferenceLeft,
    setReferenceWidth,
  });

  useAnchorMeasure(isOpen, isMobile, anchorRef, searchQuery, windowHeight, {
    setReferenceLeft,
    setReferenceTop,
    setReferenceWidth,
    setReferenceAtOrigin,
  });

  const floatingTop = toNumericStyleValue(floatingStyles.top);
  const floatingLeft = toNumericStyleValue(floatingStyles.left);

  const {
    desktopPositionStyle,
    hasResolvedDesktopPosition,
    shouldHideDesktopContent,
    shouldUseDesktopFade,
    useMeasuredTopStartPosition,
  } = computeDesktopPosition({
    isDesktopAboveSearch,
    isMobile,
    desktopPlacement,
    referenceTop,
    referenceLeft,
    referenceAtOrigin,
    desktopContentWidth,
    windowWidth,
    windowHeight,
    collisionPadding,
    floatingTop,
    floatingLeft,
    floatingStyles,
    desktopPreventInitialFlash,
    referenceWidth,
  });

  const normalizedSearch = searchable ? searchQuery.trim().toLowerCase() : "";
  const sanitizedSearchValue = searchQuery.trim();
  const showCustomOption = useMemo(
    () =>
      shouldShowCustomComboboxOption({
        options,
        searchQuery,
        searchable,
        allowCustomValue,
      }),
    [allowCustomValue, options, searchQuery, searchable],
  );

  const visibleOptions = useMemo(
    () =>
      buildVisibleComboboxOptions({
        options,
        searchQuery,
        searchable: filtersLocally({ searchable, remoteSearch }),
        allowCustomValue,
        customValuePrefix,
        customValueDescription,
        customValueKind,
      }),
    [
      allowCustomValue,
      customValueDescription,
      customValueKind,
      customValuePrefix,
      options,
      remoteSearch,
      searchQuery,
      searchable,
    ],
  );

  const orderedVisibleOptions = useMemo(
    () => orderVisibleComboboxOptions(visibleOptions, effectiveOptionsPosition),
    [effectiveOptionsPosition, visibleOptions],
  );

  const handleDesktopContentLayout = useCallback(
    (event: LayoutChangeEvent) =>
      applyDesktopContentLayout(
        event,
        setDesktopContentWidth,
        useMeasuredTopStartPosition,
        hasResolvedDesktopPosition,
        update,
      ),
    [useMeasuredTopStartPosition, hasResolvedDesktopPosition, update],
  );

  const pinDesktopOptionsToBottom = useCallback(
    () =>
      maybePinDesktopOptionsToBottom(isMobile, effectiveOptionsPosition, desktopOptionsScrollRef),
    [effectiveOptionsPosition, isMobile],
  );

  const handleDesktopOptionsContentSizeChange = useCallback(
    () => runIfPinOpen(isOpen, pinDesktopOptionsToBottom),
    [isOpen, pinDesktopOptionsToBottom],
  );

  useDesktopOptionsPinToBottom(isOpen, orderedVisibleOptions, pinDesktopOptionsToBottom);

  useDesktopFloatingUpdate(isOpen, isMobile, orderedVisibleOptions.length, searchQuery, update);

  useActiveIndexSync(
    isOpen,
    isMobile,
    orderedVisibleOptions,
    effectiveOptionsPosition,
    normalizedSearch,
    value,
    remoteSearchPending === true,
    setActiveIndex,
  );

  // Keep activeIndex aligned when a keyboard user Tabs onto a specific option button on web.
  useEffect(() => {
    if (!IS_WEB || !isOpen || isMobile) return;
    const handleFocusIn = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (target.closest("[data-combobox-trailing-action]")) return;
      const optionEl = target.closest("[data-combobox-option-index]");
      if (!optionEl) return;
      const nextIndex = Number.parseInt(
        optionEl.getAttribute("data-combobox-option-index") ?? "",
        10,
      );
      if (
        Number.isInteger(nextIndex) &&
        nextIndex >= 0 &&
        nextIndex < orderedVisibleOptions.length
      ) {
        setActiveIndex(nextIndex);
      }
    };
    document.addEventListener("focusin", handleFocusIn);
    return () => document.removeEventListener("focusin", handleFocusIn);
  }, [isMobile, isOpen, orderedVisibleOptions.length]);

  const handleSelect = useCallback(
    (id: string) => {
      onSelect(id);
      runIfSelected(keepOpenOnSelect, handleClose);
    },
    [handleClose, keepOpenOnSelect, onSelect],
  );

  const handleSubmitSearch = useCallback(
    () => runIfSubmitSearch(showCustomOption, handleSelect, sanitizedSearchValue),
    [handleSelect, sanitizedSearchValue, showCustomOption],
  );

  const handleDesktopKey = useCallback(
    (key: DesktopKey, event?: KeyboardInputEvent) => {
      return dispatchDesktopKey(
        {
          isOpen,
          orderedVisibleOptions,
          activeIndex,
          remoteSearchPending: remoteSearchPending === true,
          setActiveIndex,
          handleSelect,
          handleClose,
        },
        key,
        event,
      );
    },
    [activeIndex, handleClose, handleSelect, isOpen, orderedVisibleOptions, remoteSearchPending],
  );

  useDismissKeyboardOnOpen(isOpen, isMobile);

  const handleIndicatorStyle = useMemo(
    () => ({ backgroundColor: theme.colors.palette.zinc[600] }),
    [theme.colors.palette.zinc],
  );

  const desktopFrameStyle = useMemo(
    () =>
      buildDesktopFrameStyle({
        desktopMinWidth,
        desktopLockWidth: Boolean(desktopLockWidth),
        referenceWidth,
        desktopFixedHeight,
        desktopPositionStyle,
        shouldHideDesktopContent,
        availableHeight: availableSize?.height,
      }),
    [
      desktopMinWidth,
      desktopLockWidth,
      referenceWidth,
      desktopFixedHeight,
      desktopPositionStyle,
      shouldHideDesktopContent,
      availableSize?.height,
    ],
  );

  const desktopAboveSearchContentContainerStyle = useMemo(
    () => [styles.desktopScrollContent, styles.desktopScrollContentAboveSearch],
    [],
  );

  const hasChildren = Boolean(children);
  const overlayKeys = useMemo<readonly string[]>(() => {
    if (keyboard) return ["Escape", ...keyboard.keys];
    return hasChildren ? ["Escape"] : ["Escape", "Enter", "ArrowUp", "ArrowDown"];
  }, [hasChildren, keyboard]);
  const handleOverlayKeyDown = useCallback(
    (event: KeyboardInputEvent) => {
      if (keyboard) {
        // The children get first refusal on Escape, so a search can clear before the picker closes.
        if (event.key === "Escape" && !keyboard.onKeyDown(event)) {
          event.preventDefault();
          handleClose();
          return true;
        }
        if (event.key !== "Escape" && !keyboard.onKeyDown(event)) return false;
        event.preventDefault();
        return true;
      }
      if (hasChildren) {
        if (event.key !== "Escape") return false;
        event.preventDefault();
        handleClose();
        return true;
      }
      return isDesktopKey(event.key) ? handleDesktopKey(event.key, event) : false;
    },
    [handleClose, handleDesktopKey, hasChildren, keyboard],
  );
  const overlayHandle = useOverlayRegistration({
    active: isOpen,
    layer: floatingLayer,
    keys: overlayKeys,
    onKeyDown: handleOverlayKeyDown,
    restoreFocusRef,
  });

  const effectiveSearchPlaceholder = searchPlaceholder ?? resolvedPlaceholder;
  const coveredChildren = (
    <ActionScope activation={overlayHandle.actionScope}>{children}</ActionScope>
  );

  if (isMobile) {
    return (
      <MobileComboboxBody
        mounted={sheetMounted}
        overlayLayer={floatingLayer}
        isOpen={isOpen}
        snapPoints={snapPoints}
        handleIndicatorStyle={handleIndicatorStyle}
        titleColor={titleColor}
        title={resolvedTitle}
        header={header}
        onClose={handleClose}
        onDismissed={handleSheetDismissed}
        stickyHeader={stickyHeader}
        toolbar={toolbar}
        footer={footer}
        searchable={searchable}
        hasChildren={hasChildren}
        mobileChildrenScrollEnabled={mobileChildrenScrollEnabled}
        mobileChildrenContentContainerStyle={mobileChildrenContentContainerStyle}
        presentation={presentation}
        searchResetKey={searchResetKey}
        searchPlaceholder={effectiveSearchPlaceholder}
        searchQuery={searchQuery}
        setSearchQueryWithCallback={setSearchQueryWithCallback}
        handleSubmitSearch={handleSubmitSearch}
        orderedVisibleOptions={orderedVisibleOptions}
        value={value}
        activeIndex={activeIndex}
        emptyText={resolvedEmptyText}
        handleSelect={handleSelect}
        renderOption={renderOption}
      >
        {coveredChildren}
      </MobileComboboxBody>
    );
  }

  if (!isOpen) return null;

  return (
    <DesktopComboboxBody
      overlayLayer={floatingLayer}
      isOpen={isOpen}
      handleClose={handleClose}
      handleDesktopKey={handleDesktopKey}
      setOverlayScope={overlayHandle.ref}
      refs={refs}
      shouldUseDesktopFade={shouldUseDesktopFade}
      desktopFrameStyle={desktopFrameStyle}
      handleDesktopContentLayout={handleDesktopContentLayout}
      header={header}
      stickyHeader={stickyHeader}
      toolbar={toolbar}
      footer={footer}
      searchable={searchable}
      searchPlaceholder={effectiveSearchPlaceholder}
      searchQuery={searchQuery}
      setSearchQueryWithCallback={setSearchQueryWithCallback}
      handleSubmitSearch={handleSubmitSearch}
      effectiveOptionsPosition={effectiveOptionsPosition}
      desktopOptionsScrollRef={desktopOptionsScrollRef}
      desktopAboveSearchContentContainerStyle={desktopAboveSearchContentContainerStyle}
      handleDesktopOptionsContentSizeChange={handleDesktopOptionsContentSizeChange}
      orderedVisibleOptions={orderedVisibleOptions}
      value={value}
      activeIndex={activeIndex}
      emptyText={resolvedEmptyText}
      handleSelect={handleSelect}
      renderOption={renderOption}
      hasChildren={hasChildren}
      childrenScrollEnabled={desktopChildrenScrollEnabled}
    >
      {coveredChildren}
    </DesktopComboboxBody>
  );
}

const styles = StyleSheet.create((theme) => ({
  mobileSheetFrame: {
    flex: 1,
    minHeight: 0,
  },
  mobileSheetBody: {
    flex: 1,
    minHeight: 0,
  },
  searchInputContainer: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: theme.spacing[3],
    gap: theme.spacing[2],
    backgroundColor: theme.colors.surface1,
    borderBottomWidth: 1,
    borderBottomColor: theme.colors.border,
    ...(usesDesktopPopoverSpacing ? {} : { marginHorizontal: theme.spacing[1] }),
  },
  toolbar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    // The search field's inset, so a filled control starts on the rows' leading rail.
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
    borderBottomWidth: 1,
    borderBottomColor: theme.colors.border,
    ...(usesDesktopPopoverSpacing ? {} : { marginHorizontal: theme.spacing[1] }),
  },
  searchInput: {
    flex: 1,
    paddingVertical: theme.spacing[3],
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    outlineWidth: 0,
    outlineColor: "transparent",
  },
  comboboxItem: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: density.rowHeight,
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
    borderRadius: 0,
    ...(usesDesktopPopoverSpacing
      ? {}
      : {
          marginHorizontal: theme.spacing[1],
          marginBottom: theme.spacing[1],
        }),
  },
  // Share the highlight while each control owns its padding and hit area.
  comboboxItemSplitRow: {
    gap: 0,
    paddingHorizontal: 0,
    paddingVertical: 0,
  },
  comboboxItemSplitPressable: {
    flex: 1,
    alignSelf: "stretch",
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingLeft: theme.spacing[3],
    paddingRight: theme.spacing[1],
    paddingVertical: theme.spacing[2],
  },
  comboboxItemActionSlot: {
    alignSelf: "stretch",
  },
  comboboxItemHovered: {
    backgroundColor: theme.colors.surfaceHover,
  },
  comboboxItemHoveredElevated: {
    backgroundColor: theme.colors.surface2,
  },
  comboboxItemPressed: {
    backgroundColor: theme.colors.surfaceSelected,
  },
  comboboxItemPressedElevated: {
    backgroundColor: theme.colors.surface2,
  },
  comboboxItemActive: {
    backgroundColor: theme.colors.surfaceSelected,
  },
  comboboxItemDisabled: {
    opacity: 0.55,
  },
  comboboxItemTrailingSlot: {
    width: densityIconBox("md"),
    alignItems: "center",
    justifyContent: "center",
  },
  comboboxItemTrailingContainer: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    marginLeft: "auto",
  },
  comboboxItemContent: {
    flex: 1,
    flexShrink: 1,
  },
  comboboxItemContentInline: {
    flexDirection: "row",
    alignItems: "baseline",
    gap: theme.spacing[2],
  },
  comboboxItemLeadingSlot: {
    width: densityIconBox("md"),
    alignItems: "center",
    justifyContent: "center",
  },
  comboboxItemLabel: {
    fontSize: theme.fontSize.base,
    color: theme.colors.foreground,
    flexShrink: 0,
  },
  comboboxItemLabelPrefix: {
    fontSize: theme.fontSize.base,
    color: theme.colors.foregroundMuted,
    fontVariant: ["tabular-nums"],
    flexShrink: 0,
  },
  // The prefix holds its width; the label gives way.
  comboboxItemLabelAfterPrefix: {
    flexShrink: 1,
  },
  comboboxItemDescription: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
    flexShrink: 1,
  },
  emptyText: {
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
  footer: {
    borderTopWidth: 1,
    borderTopColor: theme.colors.border,
  },
  bottomSheetHeader: {
    paddingHorizontal: theme.spacing[6],
    paddingBottom: theme.spacing[2],
  },
  comboboxTitle: {
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    textAlign: "left",
  },
  comboboxScrollContent: {
    paddingBottom: theme.spacing[8],
    paddingHorizontal: theme.spacing[2],
    paddingTop: theme.spacing[1],
  },
  desktopOverlay: {
    flex: 1,
  },
  desktopOverlayWeb: {
    ...StyleSheet.absoluteFill,
    pointerEvents: "auto" as const,
  },
  desktopBackdrop: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  },
  desktopContainer: {
    backgroundColor: theme.colors.surface0,
    borderRadius: theme.borderRadius.lg,
    borderWidth: 1,
    borderColor: theme.colors.borderAccent,
    ...theme.shadow.md,
    maxHeight: 400,
    overflow: "hidden",
  },
  desktopScroll: {
    flexShrink: 1,
    minHeight: 0,
  },
  desktopScrollContent: {
    paddingVertical: theme.spacing[1],
  },
  desktopChildrenScrollContent: {
    // No padding — custom children (e.g. model selector) control their own spacing
  },
  desktopChildrenBody: {
    flex: 1,
    minHeight: 0,
  },
  desktopScrollContentAboveSearch: {
    flexGrow: 1,
    justifyContent: "flex-end",
  },
}));
