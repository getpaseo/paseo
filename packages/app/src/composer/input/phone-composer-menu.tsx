import type { ComponentProps, Ref } from "react";
import type { View } from "react-native";
import type { ContextWindowMeter } from "@/components/context-window-meter";
import type { AttachmentMenuItem } from "./input";

export interface PhoneComposerMenuProps {
  anchorRef: Ref<View>;
  items: AttachmentMenuItem[];
  attachmentsDisabled: boolean;
  usage: ComponentProps<typeof ContextWindowMeter> | null;
}

// Other platforms keep the existing attachment sheet and independent meter.
export function PhoneComposerMenu(_props: PhoneComposerMenuProps) {
  return null;
}
