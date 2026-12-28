import { useCallback, type ReactElement } from "react";
import {
  MenuCheckboxItem,
  MenuHint,
  MenuItem,
  MenuLabel,
  MenuRoot,
  MenuSeparator,
  MenuSurface,
  MenuTrigger,
  MenuTriggerButton,
  useMenuContext,
  type MenuSurfaceProps,
  type MenuTriggerProps,
} from "@/components/ui/menu";

/**
 * A menu opened by pressing its trigger.
 *
 * Everything below the trigger is the shared menu engine — see `@/components/ui/menu` and
 * docs/design.md §6. This file is the press-to-open shape and the `DropdownMenu*` names the app
 * already uses; `context-menu.tsx` is the same engine behind a long press.
 */

export { MenuRoot as DropdownMenu };
export { MenuTrigger as DropdownMenuTrigger };
export { MenuTriggerButton as DropdownMenuTriggerButton };
export { MenuItem as DropdownMenuItem };
export { MenuCheckboxItem as DropdownMenuCheckboxItem };
export { MenuLabel as DropdownMenuLabel };
export { MenuSeparator as DropdownMenuSeparator };
export { MenuHint as DropdownMenuHint };
export type { MenuTriggerProps as DropdownMenuTriggerProps };
export type {
  ActionStatus,
  MenuCheckboxItemProps as DropdownMenuCheckboxItemProps,
  MenuItemProps as DropdownMenuItemProps,
} from "@/components/ui/menu";
export type { MenuPageDefinition } from "@/components/ui/menu";
export {
  MenuSubTrigger as DropdownMenuSubTrigger,
  useMenuSubTrigger as useDropdownMenuSubTrigger,
} from "@/components/ui/menu";

export function DropdownMenuContent(props: MenuSurfaceProps): ReactElement | null {
  return <MenuSurface {...props} />;
}

export function useDropdownMenuClose(): () => void {
  const { setOpen } = useMenuContext("useDropdownMenuClose");
  return useCallback(() => setOpen(false), [setOpen]);
}
