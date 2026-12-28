import type { PickedImageAttachmentInput } from "@/hooks/image-attachment-picker";
import type { PhotoCapture } from "@/photo-capture";

/** After a denial iOS never asks again, so the only way forward is the system settings. */
export async function takePhotoOrOfferSettings(input: {
  capturePhoto: () => Promise<PhotoCapture>;
  confirmOpenSettings: () => Promise<boolean>;
  openSettings: () => Promise<void>;
}): Promise<PickedImageAttachmentInput[] | null> {
  const capture = await input.capturePhoto();
  if (capture.status === "taken") {
    return [capture.image];
  }
  if (capture.status === "denied" && (await input.confirmOpenSettings())) {
    await input.openSettings();
  }
  return null;
}
