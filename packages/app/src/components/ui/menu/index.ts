/**
 * The menu engine.
 *
 * One state model and one item vocabulary behind two presentations — an anchored popover on
 * wide screens, a bottom sheet on compact ones — and two trigger shapes, which live in the
 * `dropdown-menu` and `context-menu` wrappers.
 *
 * See docs/design.md §6.
 */

export {
  MenuRoot,
  MenuTrigger,
  MenuTriggerButton,
  useMenuTrigger,
  type MenuTriggerBinding,
  type MenuTriggerButtonProps,
  type MenuTriggerProps,
  type MenuTriggerState,
} from "./menu-root";
export {
  MenuSurface,
  useMenuSurface,
  type MenuFillPageDefinition,
  type MenuListPageDefinition,
  type MenuPageDefinition,
  type MenuSurfaceProps,
} from "./menu-surface";
export { MenuSubTrigger, useMenuSubTrigger, type MenuSubTriggerBinding } from "./menu-sub";
export type { MenuSubMenuBinding } from "./menu-keyboard";
export {
  MenuCheckboxItem,
  MenuHint,
  MenuItem,
  MenuLabel,
  MenuSeparator,
  MenuTextField,
  menuRowBlockInset,
  menuRowContentInset,
  useMenuItemBinding,
  type ActionStatus,
  type MenuCheckboxItemProps,
  type MenuItemBinding,
  type MenuItemProps,
} from "./menu-item";
export { MENU_ITEM_HEIGHT } from "./menu-geometry";
export {
  useMenuContext,
  useMenuDepth,
  type MenuCompactMode,
  type MenuContextValue,
  type MenuPresentation,
} from "./menu-context";
export { currentPageId, isSubPageOpen, MENU_ROOT_PATH, type MenuPath } from "./menu-navigation";
export type { Alignment, Placement, Rect, Size } from "../anchor";
