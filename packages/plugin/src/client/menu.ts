import type { ComponentType, ReactNode } from "react";
import type { PluginIcon } from "./contracts.js";

/** One declarative row or submenu in a plugin `ContextMenu` or `DropdownMenu`. */
export type MenuEntry =
  | { kind: "separator"; id: string }
  | { kind: "label"; id: string; title: string }
  | {
      kind: "item";
      id: string;
      title: string;
      icon?: PluginIcon;
      tone?: "default" | "danger";
      checked?: boolean;
      disabled?: boolean;
      visible?: boolean;
      onPress(): void | Promise<void>;
    }
  | {
      kind: "menu";
      id: string;
      title: string;
      icon?: PluginIcon;
      disabled?: boolean;
      visible?: boolean;
      items: readonly MenuEntry[];
    };

export interface ContextMenuProps {
  /** Compact bottom-sheet header on mobile. */
  title?: string;
  /** Lazy builder evaluated only while the menu is open. */
  items: () => readonly MenuEntry[];
  disabled?: boolean;
  children: ReactNode;
}

export interface DropdownMenuProps {
  /** Compact bottom-sheet header on mobile. */
  title?: string;
  /** Lazy builder evaluated only while the menu is open. */
  items: () => readonly MenuEntry[];
  disabled?: boolean;
  children: ReactNode;
}

/** Opens a cursor-anchored menu on right-click (desktop) or a bottom sheet on compact layouts. */
export declare const ContextMenu: ComponentType<ContextMenuProps>;

/** Opens a trigger-anchored menu on press (desktop) or a bottom sheet on compact layouts. */
export declare const DropdownMenu: ComponentType<DropdownMenuProps>;
