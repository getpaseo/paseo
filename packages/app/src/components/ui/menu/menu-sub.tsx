import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  type PropsWithChildren,
  type ReactElement,
  type RefObject,
} from "react";
import { Text, View, type PointerEvent } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import ChevronRight from "lucide-react-native/icons/chevron-right";
import type { Theme } from "@/styles/theme";
import { useMenuContext, useMenuDepth } from "./menu-context";
import type { MenuSubMenuBinding } from "./menu-keyboard";
import { isSubPageOpen } from "./menu-navigation";
import { useMenuSurface } from "./menu-surface";
import { MenuItem } from "./menu-item";
import { isHoverPointer } from "./menu-pointer";

const ThemedChevronRight = withUnistyles(ChevronRight);
const mutedIconMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

/**
 * A row that leads to a submenu page, showing the decision's current value on the way in
 * ("Grouping  Project ›"). Selecting it navigates rather than acting, so it never closes the
 * menu.
 *
 * Hover lives on a plain `View` wrapping the item's `Pressable`, per docs/hover.md — a
 * `Pressable` tracking its own hover would fight the one inside it. Hover only fires on web,
 * which is exactly where flyouts exist; every other platform opens the page by pressing. So does
 * a finger on the web, whose taps arrive as pointer events but are not hover.
 */
export function MenuSubTrigger({
  id,
  value,
  indicator = false,
  leading,
  disabled,
  testID,
  children,
}: PropsWithChildren<{
  /** Matches the `id` of a `MenuPageDefinition` passed to the surface. */
  id: string;
  /** Current value of the decision this row leads to. */
  value?: string;
  /** Marks the branch as holding a non-default setting, e.g. an active filter. */
  indicator?: boolean;
  /**
   * A mark for the leading slot. Root rows go without one — see docs/design.md §6 — but a trigger
   * standing in a list of options has to keep their rail, or it reads as a row that slipped out
   * of the column.
   */
  leading?: ReactElement | null;
  disabled?: boolean;
  testID?: string;
}>): ReactElement {
  const { anchorRef, isOpen, open, anchorProps, subMenu } = useMenuSubTrigger({ id, disabled });

  const trailing = useMemo(
    () => <MenuSubTrailing value={value} indicator={indicator} />,
    [value, indicator],
  );

  return (
    <View ref={anchorRef} collapsable={false} {...anchorProps}>
      <MenuItem
        active={isOpen}
        closeOnSelect={false}
        disabled={disabled}
        onSelect={open}
        subMenu={subMenu}
        leading={leading}
        trailing={trailing}
        testID={testID}
      >
        {children}
      </MenuItem>
    </View>
  );
}

export interface MenuSubTriggerBinding {
  /** Goes on the `View` the flyout anchors to. Span the surface's width so the flyout clears it. */
  anchorRef: RefObject<View | null>;
  /** Spread on that same `View`: hover intent on web popovers, nothing elsewhere. */
  anchorProps: {
    onPointerEnter?: (event: PointerEvent) => void;
    onPointerLeave?: (event: PointerEvent) => void;
  };
  /** Pass to `MenuItem` (`subMenu`) so keyboard ArrowRight/Enter/ArrowLeft navigate this submenu. */
  subMenu: MenuSubMenuBinding;
  /** The page this trigger leads to is open. */
  isOpen: boolean;
  /** Opens the page. Call it from the row's press. */
  open: () => void;
}

/**
 * The wiring behind `MenuSubTrigger`, for a row that cannot be drawn as a `MenuItem`, such as a
 * compact sub-row under a custom header. The row keeps the engine's anchor, hover intent and
 * page navigation; only its look is its own.
 */
export function useMenuSubTrigger({
  id,
  disabled = false,
}: {
  id: string;
  disabled?: boolean;
}): MenuSubTriggerBinding {
  const menu = useMenuContext("MenuSubTrigger");
  const depth = useMenuDepth();
  const { registerSubAnchor, hoverOpen, hoverClose, cancelHoverClose } =
    useMenuSurface("MenuSubTrigger");
  const anchorRef = useRef<View>(null);

  useEffect(() => {
    registerSubAnchor(id, anchorRef);
  }, [id, registerSubAnchor]);

  const isOpen = isSubPageOpen(menu.path, { id, depth });
  const tracksHover = menu.presentation === "popover" && !disabled;
  const { openSub } = menu;

  const open = useCallback(() => {
    openSub({ id, depth });
  }, [openSub, id, depth]);

  const handlePointerEnter = useCallback(
    (event: PointerEvent) => {
      if (!isHoverPointer(event)) return;
      cancelHoverClose();
      hoverOpen({ id, depth });
    },
    [cancelHoverClose, hoverOpen, id, depth],
  );

  const handlePointerLeave = useCallback(
    (event: PointerEvent) => {
      if (!isHoverPointer(event)) return;
      hoverClose(depth);
    },
    [hoverClose, depth],
  );

  const anchorProps = useMemo(
    () =>
      tracksHover ? { onPointerEnter: handlePointerEnter, onPointerLeave: handlePointerLeave } : {},
    [tracksHover, handlePointerEnter, handlePointerLeave],
  );

  const subMenu = useMemo<MenuSubMenuBinding>(() => ({ id, open }), [id, open]);

  return { anchorRef, anchorProps, subMenu, isOpen, open };
}

function MenuSubTrailing({
  value,
  indicator,
}: {
  value?: string;
  indicator: boolean;
}): ReactElement {
  return (
    <View style={styles.trailing}>
      {value ? (
        <Text style={styles.valueText} numberOfLines={1}>
          {value}
        </Text>
      ) : null}
      {indicator ? <View style={styles.indicator} testID="menu-sub-indicator" /> : null}
      <ThemedChevronRight size={14} uniProps={mutedIconMapping} />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  trailing: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
  },
  valueText: {
    fontSize: theme.fontSize.base,
    color: theme.colors.foregroundMuted,
    flexShrink: 1,
  },
  indicator: {
    width: 6,
    height: 6,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.accent,
  },
}));
