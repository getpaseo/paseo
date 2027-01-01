import { describe, expect, it } from "vitest";
import { resolvePresentationCapabilities } from "./presentation";
import * as gpuiPresentation from "./presentation.gpui";

describe("presentation capabilities per target", () => {
  it("resolves mobile and desktop presentation answers for iOS, Android, web, and Electron", () => {
    expect(resolvePresentationCapabilities({ isNative: true, isWeb: false })).toEqual({
      allowsInlineWorkspaceRename: false,
      usesCompactBottomSheet: true,
      usesDesktopPopoverSpacing: false,
      keepsPopoverMountedOnPlace: false,
      showsSidebarServiceStatus: false,
      opensSupportingViewsInWorkspace: false,
      supportsDesktopPaneSplits: false,
      showsInterfaceFontFamilySetting: false,
      initialUiBaseFontSize: 15,
      initialContentFontSize: 16,
      usesMobileContentFontMigration: true,
      composerMinInputHeight: 30,
    });
    expect(resolvePresentationCapabilities({ isNative: false, isWeb: true })).toEqual({
      allowsInlineWorkspaceRename: true,
      usesCompactBottomSheet: false,
      usesDesktopPopoverSpacing: true,
      keepsPopoverMountedOnPlace: true,
      showsSidebarServiceStatus: true,
      opensSupportingViewsInWorkspace: true,
      supportsDesktopPaneSplits: true,
      showsInterfaceFontFamilySetting: true,
      initialUiBaseFontSize: 14,
      initialContentFontSize: 15,
      usesMobileContentFontMigration: false,
      composerMinInputHeight: 46,
    });
  });

  it("exports plain desktop presentation values on GPUI without a target resolver", () => {
    expect({
      allowsInlineWorkspaceRename: gpuiPresentation.allowsInlineWorkspaceRename,
      usesCompactBottomSheet: gpuiPresentation.usesCompactBottomSheet,
      usesDesktopPopoverSpacing: gpuiPresentation.usesDesktopPopoverSpacing,
      keepsPopoverMountedOnPlace: gpuiPresentation.keepsPopoverMountedOnPlace,
      showsSidebarServiceStatus: gpuiPresentation.showsSidebarServiceStatus,
      opensSupportingViewsInWorkspace: gpuiPresentation.opensSupportingViewsInWorkspace,
      supportsDesktopPaneSplits: gpuiPresentation.supportsDesktopPaneSplits,
      showsInterfaceFontFamilySetting: gpuiPresentation.showsInterfaceFontFamilySetting,
      initialUiBaseFontSize: gpuiPresentation.initialUiBaseFontSize,
      initialContentFontSize: gpuiPresentation.initialContentFontSize,
      usesMobileContentFontMigration: gpuiPresentation.usesMobileContentFontMigration,
      composerMinInputHeight: gpuiPresentation.composerMinInputHeight,
    }).toEqual({
      allowsInlineWorkspaceRename: true,
      usesCompactBottomSheet: false,
      usesDesktopPopoverSpacing: true,
      keepsPopoverMountedOnPlace: true,
      showsSidebarServiceStatus: true,
      opensSupportingViewsInWorkspace: true,
      supportsDesktopPaneSplits: true,
      showsInterfaceFontFamilySetting: true,
      initialUiBaseFontSize: 14,
      initialContentFontSize: 15,
      usesMobileContentFontMigration: false,
      composerMinInputHeight: 46,
    });
    expect("resolvePresentationCapabilities" in gpuiPresentation).toBe(false);
  });
});
