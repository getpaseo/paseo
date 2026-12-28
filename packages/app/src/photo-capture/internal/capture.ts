import { resizeToFit } from "@/hooks/picked-image-normalizer";
import type { PhotoCapture } from "./types";

export interface CameraPhoto {
  uri: string;
  /** Pixel size after rotation. */
  width: number;
  height: number;
}

export interface SystemCamera {
  requestAccess: () => Promise<boolean>;
  /** Resolves to null when the user leaves the camera without a photo. */
  takePhoto: () => Promise<CameraPhoto | null>;
  /** Writes a JPEG copy and returns its URI. A null size keeps the photo's own size. */
  saveJpeg: (uri: string, size: { width: number } | { height: number } | null) => Promise<string>;
}

export async function capturePhotoWith(camera: SystemCamera): Promise<PhotoCapture> {
  if (!(await camera.requestAccess())) {
    return { status: "denied" };
  }

  const photo = await camera.takePhoto();
  if (!photo) {
    return { status: "cancelled" };
  }

  // The daemon shrinks larger images before the agent sees them, and rejects any over 50 megapixels.
  // Shrinking on the phone saves the upload and lets those photos through.
  const uri = await camera.saveJpeg(photo.uri, resizeToFit(photo));
  return {
    status: "taken",
    image: { source: { kind: "file_uri", uri }, mimeType: "image/jpeg", fileName: "photo.jpg" },
  };
}
