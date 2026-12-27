import type { PickedImageAttachmentInput } from "./image-attachment-picker";
import type {
  ExpoImagePickerAssetLike,
  NormalizePickedImageOptions,
} from "./picked-image-normalizer";

export type CameraCaptureResult =
  | { canceled: true }
  | { canceled: false; assets: readonly ExpoImagePickerAssetLike[] };

export interface CameraCaptureAdapter {
  ensureCameraPermission: () => Promise<boolean>;
  /**
   * Android can kill the app while the system camera is in front. The photo the
   * user took is then handed back on the next launch instead of to the original call.
   */
  getPendingResult: () => Promise<CameraCaptureResult | null>;
  launchCamera: () => Promise<CameraCaptureResult>;
  normalizeAssets: (
    assets: readonly ExpoImagePickerAssetLike[],
    options: NormalizePickedImageOptions,
  ) => Promise<PickedImageAttachmentInput[]>;
}

/**
 * The daemon shrinks larger images before the agent sees them, and rejects any over 50 megapixels.
 * Shrinking on the phone saves the upload and lets those photos through.
 */
const CAMERA_PHOTO_OPTIONS: NormalizePickedImageOptions = { downscaleOversized: true };

export interface CameraCaptureBuild {
  os: string;
  isFdroidBuild: boolean;
}

/**
 * Only phones and tablets have a system camera. `isNative` is not enough, because the GPUI desktop
 * app is native too. F-Droid builds keep the CAMERA permission and expo-image-picker, but are left
 * out until this flow has been tested on one.
 */
export function supportsCameraCapture({ os, isFdroidBuild }: CameraCaptureBuild): boolean {
  const hasSystemCamera = os === "ios" || os === "android";
  return hasSystemCamera && !isFdroidBuild;
}

export async function captureImageWithCamera(
  adapter: CameraCaptureAdapter,
): Promise<PickedImageAttachmentInput[] | null> {
  if (!(await adapter.ensureCameraPermission())) {
    return null;
  }

  const pendingResult = await adapter.getPendingResult();
  if (pendingResult && !pendingResult.canceled) {
    return await adapter.normalizeAssets(pendingResult.assets, CAMERA_PHOTO_OPTIONS);
  }

  const result = await adapter.launchCamera();
  if (result.canceled) {
    return null;
  }

  return await adapter.normalizeAssets(result.assets, CAMERA_PHOTO_OPTIONS);
}
