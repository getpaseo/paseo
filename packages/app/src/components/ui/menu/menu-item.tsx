import {
  isValidElement,
  useCallback,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PropsWithChildren,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react";
import {
  Pressable,
  Text,
  View,
  type LayoutChangeEvent,
  type PointerEvent,
  type PressableStateCallbackType,
  type ViewStyle,
} from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import Check from "lucide-react-native/icons/check";
import CheckCircle from "lucide-react-native/icons/circle-check-big";
import { EditingTextInput, type EditingTextInputHandle } from "@/components/ui/text-input";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { registerActiveOptionNode } from "@/components/ui/scroll-active-option";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { isWeb } from "@/constants/platform";
import type { Theme } from "@/styles/theme";
import { focusElementNode, readPointerPoint } from "../list-navigation";
import { MenuDepthProvider, useMenuContext, useMenuDepth } from "./menu-context";
import { MENU_ITEM_HEIGHT } from "./menu-geometry";
import {
  useMenuItemKeyboardState,
  useOptionalMenuKeyboard,
  type MenuSubMenuBinding,
} from "./menu-keyboard";
import { isHoverPointer } from "./menu-pointer";

const ThemedCheck = withUnistyles(Check);
const ThemedCheckCircle = withUnistyles(CheckCircle);
const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);

const foregroundMapping = (theme: Theme) => ({ color: theme.colors.foreground });
const mutedMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const successMapping = (theme: Theme) => ({ color: theme.colors.palette.green[500] });

/**
 * Height of the filled part of a row, which is also its hit target.
 *
 * A pointer aims; a thumb lands, so the row is sized by what is driving it. The split is on
 * breakpoint rather than on `presentation`, because the compact popover — what `compactMode`
 * defaults to — is worked with a thumb just as a sheet is, and would keep the desktop height if
 * the sheet were the thing being asked about. `md` is where `useIsCompactFormFactor` divides, so
 * this and the popover/sheet choice always turn over together.
 *
 * On desktop the number is exactly the content: 18 line + 8 padding + 2 border. Leave the text's
 * `lineHeight` to the platform and the content outgrows `minHeight`, which then does nothing and
 * the rows drift taller again. On compact, `minHeight` leads instead and the label centres in it.
 */
const MENU_ITEM_LINE_HEIGHT = 18;

/**
 * Space between two rows, owned by the page rather than the rows. Zero because only one row is
 * ever filled at a time, so a gap here buys nothing on the common frame and only costs pitch.
 *
 * This is the knob a redesign turns. Note it applies to a page's direct children, so a group of
 * rows wrapped in a `View` of its own would not receive it — at zero there is nothing to lose,
 * but anything above it wants the wrapper to carry the same style.
 */
const MENU_ROW_GAP = 0;

/** Action status for menu items with loading/success feedback. */
export type ActionStatus = "idle" | "pending" | "success";

/**
 * One page of rows — the root surface, a flyout, or a pushed sheet page.
 *
 * It owns the vertical spacing of the menu: the inset above the first row and below the last,
 * and the gap between rows. A row knows how to draw its own fill and nothing about where it sits
 * in a list, so a redesign retunes the rhythm here and never touches `MenuItem`.
 *
 * Horizontal inset stays on the row. There is one left edge and one right edge, so a row's
 * horizontal margin is not standing in for anything else, and leaving it there keeps labels,
 * hints and the custom headers callers render into a surface aligned on the same 12pt.
 *
 * It also carries the page's depth, so the two presentations cannot disagree about what a page is.
 */
function resolveMenuPageStyle(raw: boolean | "fill") {
  if (raw === "fill") return styles.rawFillPage;
  return raw ? styles.rawPage : styles.page;
}

export function MenuPage({
  depth,
  raw = false,
  onContentEndLayout,
  contentEndRef,
  children,
}: PropsWithChildren<{
  depth: number;
  raw?: boolean | "fill";
  onContentEndLayout?: (event: LayoutChangeEvent) => void;
  contentEndRef?: RefObject<View | null>;
}>): ReactElement {
  return (
    <MenuDepthProvider value={depth}>
      <View style={resolveMenuPageStyle(raw)}>
        {children}
        {onContentEndLayout ? (
          <View
            ref={contentEndRef}
            pointerEvents="none"
            style={styles.rawEndMarker}
            onLayout={onContentEndLayout}
          />
        ) : null}
      </View>
    </MenuDepthProvider>
  );
}

export function MenuLabel({
  children,
  style,
  testID,
}: PropsWithChildren<{ style?: ViewStyle | ViewStyle[]; testID?: string }>): ReactElement {
  const labelContainerStyle = useMemo(() => [styles.labelContainer, style], [style]);
  return (
    <View style={labelContainerStyle} testID={testID}>
      <Text style={styles.labelText}>{children}</Text>
    </View>
  );
}

export function MenuSeparator({
  style,
  testID,
}: {
  style?: ViewStyle;
  testID?: string;
}): ReactElement {
  const separatorStyle = useMemo(() => [styles.separator, style], [style]);
  return <View style={separatorStyle} testID={testID} />;
}

export function MenuHint({
  children,
  trailing,
  style,
  testID,
}: PropsWithChildren<{
  trailing?: ReactNode;
  style?: ViewStyle | ViewStyle[];
  testID?: string;
}>): ReactElement {
  const hintContainerStyle = useMemo(() => [styles.hintContainer, style], [style]);
  return (
    <View style={hintContainerStyle} testID={testID}>
      <Text style={styles.hintText} numberOfLines={1}>
        {children}
      </Text>
      {trailing === undefined ? null : (
        <Text style={styles.hintText} numberOfLines={1}>
          {trailing}
        </Text>
      )}
    </View>
  );
}

/**
 * Where a row's label starts, measured from the surface's edge: the fill's inset, its border and
 * its padding. Content a page renders itself — a swatch row, a caption — sits on this rail or it
 * reads as a line that slipped out of the list.
 */
export function menuRowContentInset(theme: Theme): number {
  return theme.spacing[1] + theme.borderWidth[1] + theme.spacing[2];
}

function rowPaddingVertical(theme: Theme): number {
  return theme.spacing[1];
}

/**
 * What a row adds above and below its content: its padding and its border. Taller content takes
 * this back to be as tall as the same content outside a row.
 */
export function menuRowBlockInset(theme: Theme): number {
  return rowPaddingVertical(theme) + theme.borderWidth[1];
}

/**
 * A text field on a menu page, drawn as the row it stands in for: same box as a row's fill, same
 * left rail for the text inside it. The form kit's `FormTextInput` carries a screen's geometry
 * (12pt padding, 32pt tall) and lands its text 4pt inside the labels above it, which is exactly
 * the misalignment a menu makes obvious.
 *
 * `EditingTextInput` underneath, so a compact sheet gets `BottomSheetTextInput` and the keyboard
 * moves the sheet rather than covering it. That also means the compact presentation has to be a
 * sheet: `BottomSheetTextInput` outside a sheet has no context to read.
 */
export function MenuTextField({
  initialValue,
  onChangeText,
  placeholder,
  accessibilityLabel,
  autoFocus = false,
  editable = true,
  onSubmitEditing,
  testID,
}: {
  initialValue?: string;
  onChangeText: (value: string) => void;
  placeholder: string;
  /** Falls back to `placeholder`, which already names the field. */
  accessibilityLabel?: string;
  autoFocus?: boolean;
  editable?: boolean;
  onSubmitEditing?: () => void;
  testID?: string;
}): ReactElement {
  const inputRef = useRef<EditingTextInputHandle | null>(null);
  const [focused, setFocused] = useState(false);
  const handleFocus = useCallback(() => setFocused(true), []);
  const handleBlur = useCallback(() => setFocused(false), []);
  const fieldStyle = useMemo(() => [styles.field, focused ? styles.fieldFocused : null], [focused]);

  // Focus in layout effect so menu placement and overlay focus-trap frames see the focused field
  // and leave keyboard input with it instead of focusing the first MenuItem.
  useLayoutEffect(() => {
    if (!autoFocus || !editable) return;
    inputRef.current?.focus();
  }, [autoFocus, editable]);

  return (
    <View style={fieldStyle}>
      <EditingTextInput
        ref={inputRef}
        initialValue={initialValue}
        onChangeText={onChangeText}
        onFocus={handleFocus}
        onBlur={handleBlur}
        onSubmitEditing={onSubmitEditing}
        placeholder={placeholder}
        accessibilityLabel={accessibilityLabel ?? placeholder}
        autoCapitalize="none"
        autoCorrect={false}
        autoFocus={autoFocus}
        editable={editable}
        returnKeyType="done"
        style={styles.fieldInput}
        testID={testID}
      />
    </View>
  );
}

function resolveLeadingContent(input: {
  isPending: boolean | undefined;
  isSuccess: boolean;
  leading: ReactElement | null;
}): ReactElement | null {
  const { isPending, isSuccess, leading } = input;
  if (isPending) {
    return <ThemedLoadingSpinner size={16} uniProps={mutedMapping} />;
  }
  if (isSuccess) {
    return <ThemedCheckCircle size={16} uniProps={successMapping} />;
  }
  return leading;
}

function resolveItemLabel(input: {
  children: ReactNode;
  isPending: boolean | undefined;
  isSuccess: boolean;
  pendingLabel?: string;
  successLabel?: string;
}): ReactNode {
  const { children, isPending, isSuccess, pendingLabel, successLabel } = input;
  if (isPending && pendingLabel) return pendingLabel;
  if (isSuccess && successLabel) return successLabel;
  return children;
}

function resolveTrailingContent(input: {
  trailing: ReactElement | null | undefined;
  showSelectedCheck: boolean;
  selected: boolean | undefined;
}): ReactElement | null {
  if (input.trailing !== undefined) return input.trailing;
  if (!input.showSelectedCheck && input.selected) {
    return <ThemedCheck size={16} uniProps={mutedMapping} />;
  }
  return null;
}

function useSheetSpaceKeyProps(
  enabled: boolean,
  onPress: () => void,
): { onKeyDown?: (event: { key?: string; preventDefault?: () => void }) => void } {
  return useMemo(() => {
    if (!isWeb || !enabled) return {};
    return {
      // React Native Web's Pressable activates Space only for role="button", not menuitem/checkbox.
      onKeyDown: (event: { key?: string; preventDefault?: () => void }) => {
        if (event.key === " " || event.key === "Spacebar") {
          event.preventDefault?.();
          onPress();
        }
      },
    };
  }, [enabled, onPress]);
}

export interface MenuItemProps {
  description?: string;
  /** `warning` for a description that reports something wrong with the row's subject. */
  descriptionTone?: "muted" | "warning";
  onSelect?: () => void;
  disabled?: boolean;
  muted?: boolean;
  destructive?: boolean;
  /**
   * This row's value is the chosen one. Draws a check and nothing else — a checked row that is
   * also filled in reads as two different claims about the same state.
   */
  selected?: boolean;
  /** Reserves a leading check column so a group of items stays aligned whether ticked or not. */
  showSelectedCheck?: boolean;
  /**
   * This row's submenu is open. Distinct from `selected`: it is about where you are, not what
   * you picked, so it takes the background that `selected` gives up.
   */
  active?: boolean;
  leading?: ReactElement | null;
  trailing?: ReactElement | null;
  /** @deprecated Use `status` instead */
  loading?: boolean;
  status?: ActionStatus;
  /** Label to show while pending (e.g. "Pushing…") */
  pendingLabel?: string;
  /** Label to show on success (e.g. "Pushed") */
  successLabel?: string;
  closeOnSelect?: boolean;
  /** Binds this row to a submenu page when rendered via `useMenuSubTrigger`. */
  subMenu?: MenuSubMenuBinding;
  testID?: string;
  tooltip?: string;
  accessibilityLabel?: string;
  accessibilityRole?: "menuitem" | "checkbox";
  "aria-busy"?: boolean;
}

export function MenuItem({
  accessibilityRole = "menuitem",
  ...props
}: PropsWithChildren<MenuItemProps>): ReactElement {
  return <MenuRow {...props} accessibilityRole={accessibilityRole} />;
}

export interface MenuCheckboxItemProps extends Omit<MenuItemProps, "selected" | "onSelect"> {
  checked: boolean;
  onToggle: () => void;
}

/**
 * A toggleable menu row that stays open on press by default and exposes `checkbox` semantics so
 * screen readers announce its checked state.
 */
export function MenuCheckboxItem({
  checked,
  onToggle,
  closeOnSelect = false,
  ...rest
}: PropsWithChildren<MenuCheckboxItemProps>): ReactElement {
  return (
    <MenuRow
      {...rest}
      selected={checked}
      onSelect={onToggle}
      closeOnSelect={closeOnSelect}
      accessibilityRole="checkbox"
    />
  );
}

function MenuRowDescription({
  text,
  tone,
}: {
  text: string;
  tone: NonNullable<MenuItemProps["descriptionTone"]>;
}): ReactElement {
  return (
    <Text
      numberOfLines={2}
      style={[styles.itemDescription, tone === "warning" ? styles.itemDescriptionWarning : null]}
    >
      {text}
    </Text>
  );
}

interface FocusLikeEvent {
  target?: unknown;
  currentTarget?: unknown;
}

export interface MenuItemBinding {
  optionId: string;
  isKeyboardActive: boolean;
  suppressHover: boolean;
  pressableProps: {
    ref: (node: View | null) => void;
    nativeID: string;
    tabIndex: 0 | -1;
    dataSet: { menuItem: "true"; menuDisabled: "true" | "false" };
    onFocus: (event?: FocusLikeEvent) => void;
    onBlur: (event?: FocusLikeEvent) => void;
    onPointerMove: (event: PointerEvent) => void;
    onKeyDown?: (event: { key?: string; preventDefault?: () => void }) => void;
  };
}

/**
 * Wires any custom row rendered inside `<MenuSurface>` (including `MenuItem` and
 * `ComposerTrackRow`) into the menu's keyboard navigation, active-option scroll tracking,
 * hover coordination, and compact-sheet Space activation.
 */
export function useMenuItemBinding({
  disabled = false,
  onPress,
  subMenu,
}: {
  disabled?: boolean;
  onPress: () => void;
  subMenu?: MenuSubMenuBinding;
}): MenuItemBinding {
  const { presentation } = useMenuContext("MenuItem");
  const isSheet = presentation === "sheet";
  const depth = useMenuDepth();
  const keyboard = useOptionalMenuKeyboard();
  const itemId = useId();
  const optionId = `menu-item-${itemId}`;
  const pressableRef = useRef<View | null>(null);
  const onPressRef = useRef(onPress);
  onPressRef.current = onPress;
  const openSubRef = useRef(subMenu?.open);
  openSubRef.current = subMenu?.open;

  const { isActive: isKeyboardActive, suppressHover } = useMenuItemKeyboardState(
    isSheet ? null : keyboard,
    itemId,
  );
  const sheetKeyProps = useSheetSpaceKeyProps(isSheet, onPress);

  const setItemRef = useCallback(
    (node: View | null) => {
      pressableRef.current = node;
      registerActiveOptionNode(optionId, node);
    },
    [optionId],
  );

  const subPageId = subMenu?.id ?? null;
  useLayoutEffect(() => {
    if (!keyboard || isSheet) return undefined;
    return keyboard.registerItem({
      id: itemId,
      optionId,
      depth,
      disabled,
      subPageId,
      activate: () => onPressRef.current(),
      openSub: subPageId ? () => openSubRef.current?.() : undefined,
      focus: () => focusElementNode(pressableRef.current, { preventScroll: true }),
      getNode: () => pressableRef.current,
    });
  }, [depth, disabled, isSheet, itemId, keyboard, optionId, subPageId]);

  const handleFocus = useCallback(
    (event?: FocusLikeEvent) => {
      if (!keyboard || isSheet) return;
      if (
        event?.target !== undefined &&
        event?.currentTarget !== undefined &&
        event.target !== event.currentTarget
      ) {
        return;
      }
      keyboard.onItemFocus(depth, itemId);
    },
    [depth, isSheet, itemId, keyboard],
  );

  const handleBlur = useCallback(
    (event?: FocusLikeEvent) => {
      if (!keyboard || isSheet) return;
      if (
        event?.target !== undefined &&
        event?.currentTarget !== undefined &&
        event.target !== event.currentTarget
      ) {
        return;
      }
      keyboard.onItemBlur(depth, itemId);
    },
    [depth, isSheet, itemId, keyboard],
  );

  const handlePointerMove = useCallback(
    (event: PointerEvent) => {
      if (!keyboard || isSheet || disabled || !isHoverPointer(event)) return;
      keyboard.onItemPointerMove(depth, itemId, readPointerPoint(event));
    },
    [depth, disabled, isSheet, itemId, keyboard],
  );

  const dataSet = useMemo(
    () => ({
      menuItem: "true" as const,
      menuDisabled: disabled ? ("true" as const) : ("false" as const),
    }),
    [disabled],
  );

  const pressableProps = useMemo(
    () => ({
      ...sheetKeyProps,
      ref: setItemRef,
      nativeID: optionId,
      // Popovers manage focus via arrow keys; compact sheets rely on the browser's Tab order.
      tabIndex: isSheet ? (0 as const) : (-1 as const),
      dataSet,
      onFocus: handleFocus,
      onBlur: handleBlur,
      onPointerMove: handlePointerMove,
    }),
    [
      dataSet,
      handleBlur,
      handleFocus,
      handlePointerMove,
      isSheet,
      optionId,
      setItemRef,
      sheetKeyProps,
    ],
  );

  return {
    optionId,
    isKeyboardActive,
    suppressHover,
    pressableProps,
  };
}

function resolveMenuRowBehavior(input: {
  disabled: boolean | undefined;
  loading: boolean | undefined;
  status: ActionStatus | undefined;
  active: boolean;
  closeOnSelect: boolean;
  onSelect: (() => void) | undefined;
  subMenu: MenuSubMenuBinding | undefined;
}) {
  const isPending = input.status === "pending" || input.loading;
  const isSuccess = input.status === "success";
  const isDisabled = Boolean(input.disabled || isPending || isSuccess);
  const resolvedActive = input.active || Boolean(input.subMenu?.isOpen);
  const resolvedCloseOnSelect = input.subMenu ? false : input.closeOnSelect;
  const resolvedOnSelect = input.onSelect ?? input.subMenu?.open;
  return {
    isPending,
    isSuccess,
    isDisabled,
    resolvedActive,
    resolvedCloseOnSelect,
    resolvedOnSelect,
  };
}

function MenuRow({
  children,
  description,
  descriptionTone = "muted",
  onSelect,
  disabled,
  muted = false,
  destructive,
  selected,
  showSelectedCheck = false,
  active = false,
  leading,
  trailing,
  loading,
  status,
  pendingLabel,
  successLabel,
  closeOnSelect = true,
  subMenu,
  testID,
  tooltip,
  accessibilityLabel,
  "aria-busy": ariaBusy,
  accessibilityRole,
}: PropsWithChildren<
  MenuItemProps & { accessibilityRole: "menuitem" | "checkbox" }
>): ReactElement {
  const { selectItem } = useMenuContext("MenuItem");
  const {
    isPending,
    isSuccess,
    isDisabled,
    resolvedActive,
    resolvedCloseOnSelect,
    resolvedOnSelect,
  } = resolveMenuRowBehavior({
    disabled,
    loading,
    status,
    active,
    closeOnSelect,
    onSelect,
    subMenu,
  });

  const leadingContent = resolveLeadingContent({
    isPending,
    isSuccess,
    leading: leading ?? null,
  });

  const label = resolveItemLabel({ children, isPending, isSuccess, pendingLabel, successLabel });

  const trailingContent = resolveTrailingContent({ trailing, showSelectedCheck, selected });

  const handleItemPress = useCallback(() => {
    if (isDisabled) return;
    selectItem(resolvedOnSelect, resolvedCloseOnSelect);
  }, [isDisabled, selectItem, resolvedOnSelect, resolvedCloseOnSelect]);

  const { isKeyboardActive, suppressHover, pressableProps } = useMenuItemBinding({
    disabled: isDisabled,
    onPress: handleItemPress,
    subMenu,
  });

  // A row that draws a check has to say so as well: a multi-select page is a list of things that
  // are on or off, and the check is the only thing telling a sighted user which. Rows that answer
  // no such question stay plain buttons.
  const accessibilityState = useMemo(
    () => (selected === undefined ? undefined : { checked: selected }),
    [selected],
  );

  const itemPressableStyle = useCallback(
    ({
      pressed,
      hovered = false,
      focused = false,
    }: PressableStateCallbackType & { hovered?: boolean; focused?: boolean }) => [
      styles.item,
      resolvedActive ? styles.itemActive : null,
      isDisabled ? styles.itemDisabled : null,
      muted && !isDisabled ? styles.itemMuted : null,
      hovered && !pressed && !isDisabled && !suppressHover ? styles.itemHovered : null,
      (focused || isKeyboardActive) && !isDisabled ? styles.itemHovered : null,
      pressed && !isDisabled ? styles.itemPressed : null,
    ],
    [resolvedActive, isDisabled, isKeyboardActive, muted, suppressHover],
  );

  const itemTextStyle = useMemo(
    () => [
      styles.itemText,
      destructive && !isSuccess ? styles.itemTextDestructive : null,
      isSuccess ? styles.itemTextSuccess : null,
      muted && !isDisabled ? styles.itemTextMuted : null,
    ],
    [destructive, isSuccess, muted, isDisabled],
  );
  const content = (
    <Pressable
      {...pressableProps}
      testID={testID}
      accessibilityRole={accessibilityRole}
      accessibilityLabel={accessibilityLabel}
      aria-busy={ariaBusy}
      accessibilityState={accessibilityState}
      aria-checked={selected}
      disabled={isDisabled}
      onPress={handleItemPress}
      style={itemPressableStyle}
    >
      {showSelectedCheck ? (
        <View style={styles.checkSlot}>
          {selected ? <ThemedCheck size={16} uniProps={foregroundMapping} /> : null}
        </View>
      ) : null}
      {leadingContent ? <View style={styles.leadingSlot}>{leadingContent}</View> : null}
      {isValidElement(label) ? (
        <View style={styles.customItemContent}>{label}</View>
      ) : (
        <View style={styles.itemContent}>
          <Text numberOfLines={1} style={itemTextStyle}>
            {label}
          </Text>
          {description && !isPending && !isSuccess ? (
            <MenuRowDescription text={description} tone={descriptionTone} />
          ) : null}
        </View>
      )}
      {trailingContent ? <View style={styles.trailingSlot}>{trailingContent}</View> : null}
    </Pressable>
  );

  if (!tooltip) {
    return content;
  }

  return (
    <Tooltip delayDuration={250} enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger asChild>{content}</TooltipTrigger>
      <TooltipContent side="right" align="center" offset={10}>
        <Text style={styles.tooltipText}>{tooltip}</Text>
      </TooltipContent>
    </Tooltip>
  );
}

const styles = StyleSheet.create((theme) => ({
  page: {
    paddingVertical: theme.spacing[1],
    gap: MENU_ROW_GAP,
  },
  rawPage: {
    flexGrow: 1,
    flexShrink: 1,
    minHeight: 0,
  },
  rawFillPage: {
    flex: 1,
    minHeight: 0,
  },
  rawEndMarker: {
    height: 0,
    flexShrink: 0,
  },
  labelContainer: {
    paddingHorizontal: theme.spacing[3],
    paddingTop: theme.spacing[2],
    paddingBottom: theme.spacing[1],
  },
  labelText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  // `border` sits between surface1 and surface2, which put it within a hair of the hover fill and
  // made separators vanish against a hovered row. `borderAccent` is the colour the menu surface
  // already outlines itself with, so the divider reads as part of the same frame.
  //
  // The one thing on a page that wants more room than the row gap gives it, so it says so here.
  // That is one number controlling one gap: rows no longer carry vertical spacing of their own,
  // so there is nothing left for this to double up with.
  //
  // No horizontal margin, and the page has no horizontal padding, so the rule still runs the
  // full width of the surface rather than reading as an inset tick between two chips.
  separator: {
    height: 1,
    marginVertical: theme.spacing[1],
    backgroundColor: theme.colors.borderAccent,
  },
  // A hint with `trailing` is a key on the left edge and its value on the right, so the values
  // line up down the menu's right rail instead of ragging with the length of each key.
  hintContainer: {
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
  },
  hintText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
    flexShrink: 1,
  },
  tooltipText: {
    fontSize: theme.fontSize.base,
    color: theme.colors.foreground,
  },
  // The fill is inset from the surface's edges and rounded, so a hovered row reads as a chip
  // sitting inside the menu rather than a band across it.
  //
  // The inset is taken out of the row, not added to it: margin 4 + padding 8 + border 1 lands the
  // label at the same 13pt it always sat at.
  //
  // Horizontal only. Vertical spacing — the inset above the first row and below the last, and the
  // gap between rows — belongs to `MenuPage`. A margin here would have to be both of those at
  // once, and since margins do not collapse it would land as one unit at the edges and two
  // between rows, so shrinking the gap would eat the inset with it.
  item: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: MENU_ITEM_HEIGHT,
    gap: theme.spacing[2],
    marginHorizontal: theme.spacing[1],
    paddingHorizontal: theme.spacing[2],
    paddingVertical: rowPaddingVertical(theme),
    borderWidth: theme.borderWidth[1],
    borderColor: "transparent",
    borderRadius: theme.borderRadius.md,
    outlineWidth: 0,
    outlineColor: "transparent",
  },
  // The same box as `item`, filled the way a hovered row is filled, so the field sits in the
  // column of rows rather than beside it. Every number here is `item`'s: change one, change both.
  field: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: MENU_ITEM_HEIGHT,
    marginHorizontal: theme.spacing[1],
    paddingHorizontal: theme.spacing[2],
    paddingVertical: rowPaddingVertical(theme),
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.borderAccent,
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.surface2,
  },
  fieldFocused: {
    borderColor: theme.colors.borderFocus,
  },
  fieldInput: {
    flex: 1,
    minWidth: 0,
    fontSize: theme.fontSize.sm,
    lineHeight: MENU_ITEM_LINE_HEIGHT,
    paddingVertical: 0,
    paddingHorizontal: 0,
    outlineWidth: 0,
    outlineColor: "transparent",
  },
  itemHovered: {
    backgroundColor: theme.colors.surface2,
  },
  itemPressed: {
    backgroundColor: theme.colors.surface2,
  },
  // The row you are inside, not the value you chose. A chosen value is marked by its check.
  itemActive: {
    backgroundColor: theme.colors.surface2,
  },
  itemDisabled: {
    opacity: 0.5,
  },
  itemMuted: {
    opacity: 0.72,
  },
  itemText: {
    fontSize: theme.fontSize.base,
    lineHeight: MENU_ITEM_LINE_HEIGHT,
    color: theme.colors.foreground,
    fontWeight: theme.fontWeight.normal,
  },
  itemTextMuted: {
    color: theme.colors.foregroundMuted,
  },
  itemTextDestructive: {
    color: theme.colors.destructive,
  },
  itemTextSuccess: {
    color: theme.colors.palette.green[500],
  },
  itemDescription: {
    marginTop: 2,
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  itemDescriptionWarning: {
    color: theme.colors.statusWarning,
  },
  checkSlot: {
    width: 16,
    alignItems: "center",
    justifyContent: "center",
  },
  leadingSlot: {
    width: 16,
    alignItems: "center",
    justifyContent: "center",
  },
  trailingSlot: {
    marginLeft: "auto",
    alignItems: "center",
    justifyContent: "center",
  },
  itemContent: {
    flexShrink: 1,
    minWidth: 0,
  },
  customItemContent: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
  },
}));
