import { useCallback } from "react";
import { Alert, Linking } from "react-native";
import * as ImagePicker from "expo-image-picker";
import { useTranslation } from "react-i18next";
import { getDesktopHost, isElectronRuntime } from "@/desktop/host";
import {
  normalizePickedImageAssets,
  pickImagesWithDesktopDialog,
  type PickedImageAttachmentInput,
} from "@/hooks/image-attachment-picker";
import { isWeb } from "@/constants/platform";
import { takePhotoOrOfferSettings } from "@/hooks/take-photo";
import { i18n } from "@/i18n/i18next";
import { capturePhoto } from "@/photo-capture";
import { confirmDialog } from "@/utils/confirm-dialog";

/** Both resolve to null when the user backs out, and reject when an image could not be read. */
interface UseImageAttachmentPickerResult {
  pickImages: () => Promise<PickedImageAttachmentInput[] | null>;
  takePhoto: () => Promise<PickedImageAttachmentInput[] | null>;
}

let isPicking = false;

/** The system shows one picker or camera at a time, so a second request is ignored. */
async function pickOneAtATime(
  pick: () => Promise<PickedImageAttachmentInput[] | null>,
): Promise<PickedImageAttachmentInput[] | null> {
  if (isPicking) {
    return null;
  }

  isPicking = true;
  try {
    return await pick();
  } finally {
    isPicking = false;
  }
}

async function ensureMediaLibraryPermission(): Promise<boolean> {
  let permission = await ImagePicker.getMediaLibraryPermissionsAsync();
  if (!permission.granted) {
    permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
  }
  if (!permission.granted) {
    Alert.alert(
      i18n.t("imageAttachmentPicker.permissionTitle"),
      i18n.t("imageAttachmentPicker.permissionMessage"),
    );
    return false;
  }
  return true;
}

/**
 * Opens the app's image picker: the desktop file dialog in Electron, the photo library on
 * iOS and Android, and the browser file chooser on web. Resolves null when the user cancels,
 * denies access, or another pick is already open. Rejects when reading the selection fails.
 */
export function pickImageAttachments(): Promise<PickedImageAttachmentInput[] | null> {
  return pickOneAtATime(async () => {
    if (isWeb && isElectronRuntime()) {
      const selectedImages = await pickImagesWithDesktopDialog(getDesktopHost()?.dialog);
      return selectedImages.length === 0 ? null : selectedImages;
    }

    if (!(await ensureMediaLibraryPermission())) {
      return null;
    }

    const pendingResult = await ImagePicker.getPendingResultAsync();
    if (pendingResult && "canceled" in pendingResult && !pendingResult.canceled) {
      return await normalizePickedImageAssets(pendingResult.assets);
    }

    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ["images"] as ImagePicker.MediaType[],
      allowsMultipleSelection: true,
      quality: 1,
    });
    if (result.canceled) {
      return null;
    }
    return await normalizePickedImageAssets(result.assets);
  });
}

export function useImageAttachmentPicker(): UseImageAttachmentPickerResult {
  const { t } = useTranslation();

  const takePhoto = useCallback(
    () =>
      pickOneAtATime(() =>
        takePhotoOrOfferSettings({
          capturePhoto,
          confirmOpenSettings: () =>
            confirmDialog({
              title: t("imageAttachmentPicker.permissionTitle"),
              message: t("imageAttachmentPicker.cameraPermissionMessage"),
              confirmLabel: t("imageAttachmentPicker.openSettings"),
              cancelLabel: t("common.actions.cancel"),
            }),
          openSettings: () => Linking.openSettings(),
        }),
      ),
    [t],
  );

  return { pickImages: pickImageAttachments, takePhoto };
}
