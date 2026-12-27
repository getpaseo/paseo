import { File } from "expo-file-system";
import { ImageManipulator, SaveFormat } from "expo-image-manipulator";
import {
  normalizePickedImageAssetsWith,
  type ExpoImagePickerAssetLike,
  type NormalizePickedImageOptions,
  type PickedImageAttachmentInput,
  type RenderPickedImageOptions,
} from "./picked-image-normalizer";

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

async function renderPickedImage(uri: string, options: RenderPickedImageOptions): Promise<string> {
  const context = ImageManipulator.manipulate(uri);
  let image: Awaited<ReturnType<typeof context.renderAsync>> | null = null;

  try {
    if (options.resize) {
      context.resize(options.resize);
    }
    image = await context.renderAsync();
    const result = await image.saveAsync(
      options.format === "jpeg"
        ? { format: SaveFormat.JPEG, compress: options.compress }
        : { format: SaveFormat.PNG },
    );
    return result.uri;
  } finally {
    image?.release();
    context.release();
  }
}

export async function normalizePickedImageAssets(
  assets: readonly ExpoImagePickerAssetLike[],
  options: NormalizePickedImageOptions = {},
): Promise<PickedImageAttachmentInput[]> {
  return normalizePickedImageAssetsWith(assets, renderPickedImage, {
    ...options,
    readHeader: readPickedImageHeader,
  });
}

export async function pickImagesWithDesktopDialog(
  _dialog?: unknown,
): Promise<PickedImageAttachmentInput[]> {
  throw new Error("Desktop dialog API is not available on native.");
}
