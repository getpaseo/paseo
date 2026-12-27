import { File } from "expo-file-system";
import {
  normalizePickedImageAssetsWith,
  type ExpoImagePickerAssetLike,
  type PickedImageAttachmentInput,
} from "./picked-image-normalizer";
import { renderPickedImage } from "./render-picked-image";

export type {
  ExpoImagePickerAssetLike,
  PickedImageAttachmentInput,
  PickedImageSource,
  ReadPickedImageHeader,
  RenderPickedImage,
} from "./picked-image-normalizer";

const HEADER_SNIFF_BYTES = 12;

async function readPickedImageHeader(uri: string): Promise<Uint8Array | null> {
  try {
    const handle = new File(uri).open();
    try {
      return handle.readBytes(HEADER_SNIFF_BYTES);
    } finally {
      handle.close();
    }
  } catch {
    return null;
  }
}

export async function normalizePickedImageAssets(
  assets: readonly ExpoImagePickerAssetLike[],
): Promise<PickedImageAttachmentInput[]> {
  return normalizePickedImageAssetsWith(assets, renderPickedImage, readPickedImageHeader);
}

export async function pickImagesWithDesktopDialog(
  _dialog?: unknown,
): Promise<PickedImageAttachmentInput[]> {
  throw new Error("Desktop dialog API is not available on native.");
}
