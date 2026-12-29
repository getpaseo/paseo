import { useCallback, useMemo, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { withUnistyles } from "react-native-unistyles";
import Copy from "lucide-react-native/icons/copy";
import Download from "lucide-react-native/icons/download";
import { ContextMenu, ContextMenuContent, ContextMenuItem } from "@/components/ui/context-menu";
import type { Rect } from "@/components/ui/menu";
import { useOptionalToast } from "@/contexts/toast-context";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import { copyImageFromUri, saveImageFromUri, supportsImageContextMenu } from "./actions";
import { suggestImageFileName } from "./filename";

export { copyImageFromUri, saveImageFromUri, supportsImageContextMenu, suggestImageFileName };

const mutedIconMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const ThemedCopy = withUnistyles(Copy);
const ThemedDownload = withUnistyles(Download);

export interface ImageContextMenuProps {
  open: boolean;
  anchorRect: Rect | null;
  uri: string | null;
  suggestedFileName?: string | null;
  onClose: () => void;
  onDismissed?: () => void;
  testID?: string;
}

/** Desktop right-click menu for images with Copy Image and Save Image As…. */
export function ImageContextMenu({
  open,
  anchorRect,
  uri,
  suggestedFileName,
  onClose,
  onDismissed,
  testID = "image-context-menu",
}: ImageContextMenuProps): ReactElement | null {
  const { t } = useTranslation();
  const toast = useOptionalToast();

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen) onClose();
    },
    [onClose],
  );

  const handleCopy = useCallback(() => {
    if (!uri) return;
    void copyImageFromUri(uri).then(
      () => toast?.copied(t("workspace.imageActions.imageCopiedLabel")),
      (error) => {
        console.warn("[ImageContextMenu] Failed to copy image", error);
        toast?.error(t("workspace.imageActions.copyFailed"));
      },
    );
  }, [t, toast, uri]);

  const handleSave = useCallback(() => {
    if (!uri) return;
    const fileName = suggestImageFileName(uri, suggestedFileName);
    void saveImageFromUri(uri, fileName).catch((error) => {
      console.warn("[ImageContextMenu] Failed to save image", error);
      toast?.error(t("workspace.imageActions.saveFailed"));
    });
  }, [suggestedFileName, t, toast, uri]);

  const copyIcon = useMemo(
    () => <ThemedCopy size={ICON_SIZE.sm} uniProps={mutedIconMapping} />,
    [],
  );
  const saveIcon = useMemo(
    () => <ThemedDownload size={ICON_SIZE.sm} uniProps={mutedIconMapping} />,
    [],
  );

  if (!supportsImageContextMenu || !uri || !anchorRect) {
    return null;
  }

  return (
    <ContextMenu
      open={open}
      anchorRect={anchorRect}
      enabledOnMobile={false}
      onOpenChange={handleOpenChange}
    >
      <ContextMenuContent testID={testID} onDismissed={onDismissed}>
        <ContextMenuItem leading={copyIcon} onSelect={handleCopy} testID={`${testID}-copy`}>
          {t("workspace.imageActions.copyImage")}
        </ContextMenuItem>
        <ContextMenuItem leading={saveIcon} onSelect={handleSave} testID={`${testID}-save`}>
          {t("workspace.imageActions.saveImageAs")}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}
