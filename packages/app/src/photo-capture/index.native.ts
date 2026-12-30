import { capturePhotoWith } from "./internal/capture";
import { systemCamera } from "./internal/system-camera";
import type { PhotoCapture } from "./internal/types";

export type { PhotoCapture };

export const supportsPhotoCapture = true;

/** Opens the phone's camera, asking for access first when it has not been granted. */
export function capturePhoto(): Promise<PhotoCapture> {
  return capturePhotoWith(systemCamera);
}
