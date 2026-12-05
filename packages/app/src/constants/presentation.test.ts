import { describe, expect, it } from "vitest";
import { resolvePresentationCapabilities } from "./presentation";

describe("presentation capabilities per target", () => {
  it("resolves mobile and desktop presentation answers for iOS, Android, web, and Electron", () => {
    expect(resolvePresentationCapabilities({ isNative: true, isWeb: false })).toEqual({
      allowsInlineWorkspaceRename: false,
      usesCompactBottomSheet: true,
      usesDesktopPopoverSpacing: false,
      initialUiBaseFontSize: 15,
      initialContentFontSize: 16,
      usesMobileContentFontMigration: true,
      composerMinInputHeight: 30,
    });
    expect(resolvePresentationCapabilities({ isNative: false, isWeb: true })).toEqual({
      allowsInlineWorkspaceRename: true,
      usesCompactBottomSheet: false,
      usesDesktopPopoverSpacing: true,
      initialUiBaseFontSize: 14,
      initialContentFontSize: 15,
      usesMobileContentFontMigration: false,
      composerMinInputHeight: 46,
    });
  });
});
