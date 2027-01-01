import { FONT_SIZE } from "@/styles/theme";
import { isNative, isWeb } from "./platform";

export interface PresentationCapabilities {
  /** Wide sidebar rows rename in place instead of opening a rename modal. */
  allowsInlineWorkspaceRename: boolean;
  /** Compact screens present bottom sheets (`SheetFlatList` / Gorhom modal) instead of dialogs. */
  usesCompactBottomSheet: boolean;
  /** Popover lists use tight desktop row padding instead of touch-sheet spacing. */
  usesDesktopPopoverSpacing: boolean;
  /** Popovers stay mounted across initial placement instead of remounting to replay a native entering keyframe. */
  keepsPopoverMountedOnPlace: boolean;
  /** Sidebar workspace rows show running service indicators when wide. */
  showsSidebarServiceStatus: boolean;
  /** Wide Explorer separates Changes navigation (tree) from workspace diff and PR views. */
  opensSupportingViewsInWorkspace: boolean;
  /** Wide workspaces split panes and drag tabs between them. */
  supportsDesktopPaneSplits: boolean;
  /** Appearance settings exposes the custom Interface font family input. */
  showsInterfaceFontFamilySetting: boolean;
  /** Initial UI font size (pt) when no user preference is saved. */
  initialUiBaseFontSize: number;
  /** Initial chat content font size (pt) when no user preference is saved. */
  initialContentFontSize: number;
  /** Whether legacy 15 pt persisted content size migrates up to the mobile 16 pt default. */
  usesMobileContentFontMigration: boolean;
  /** Minimum multiline composer input height (pt). */
  composerMinInputHeight: number;
}

export function resolvePresentationCapabilities(input: {
  isNative: boolean;
  isWeb: boolean;
}): PresentationCapabilities {
  return {
    allowsInlineWorkspaceRename: input.isWeb,
    usesCompactBottomSheet: input.isNative,
    usesDesktopPopoverSpacing: input.isWeb,
    keepsPopoverMountedOnPlace: input.isWeb,
    showsSidebarServiceStatus: !input.isNative,
    opensSupportingViewsInWorkspace: !input.isNative,
    supportsDesktopPaneSplits: input.isWeb,
    showsInterfaceFontFamilySetting: !input.isNative,
    initialUiBaseFontSize: input.isNative ? 15 : FONT_SIZE.base,
    initialContentFontSize: input.isNative ? 16 : FONT_SIZE.content,
    usesMobileContentFontMigration: input.isNative,
    composerMinInputHeight: input.isWeb ? 46 : 30,
  };
}

const CAPABILITIES = resolvePresentationCapabilities({ isNative, isWeb });

export const allowsInlineWorkspaceRename = CAPABILITIES.allowsInlineWorkspaceRename;
export const usesCompactBottomSheet = CAPABILITIES.usesCompactBottomSheet;
export const usesDesktopPopoverSpacing = CAPABILITIES.usesDesktopPopoverSpacing;
export const keepsPopoverMountedOnPlace = CAPABILITIES.keepsPopoverMountedOnPlace;
export const showsSidebarServiceStatus = CAPABILITIES.showsSidebarServiceStatus;
export const opensSupportingViewsInWorkspace = CAPABILITIES.opensSupportingViewsInWorkspace;
export const supportsDesktopPaneSplits = CAPABILITIES.supportsDesktopPaneSplits;
export const showsInterfaceFontFamilySetting = CAPABILITIES.showsInterfaceFontFamilySetting;
export const initialUiBaseFontSize = CAPABILITIES.initialUiBaseFontSize;
export const initialContentFontSize = CAPABILITIES.initialContentFontSize;
export const usesMobileContentFontMigration = CAPABILITIES.usesMobileContentFontMigration;
export const composerMinInputHeight = CAPABILITIES.composerMinInputHeight;
