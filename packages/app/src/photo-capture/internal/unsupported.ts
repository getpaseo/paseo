import type { PhotoCapture } from "./types";

export type { PhotoCapture };

export const supportsPhotoCapture = false;

export async function capturePhoto(): Promise<PhotoCapture> {
  throw new Error("This platform has no system camera.");
}
