import type { PickedImageAttachmentInput } from "@/hooks/image-attachment-picker";

export type PhotoCapture =
  | { status: "taken"; image: PickedImageAttachmentInput }
  | { status: "cancelled" }
  | { status: "denied" };
